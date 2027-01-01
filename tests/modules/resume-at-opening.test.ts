import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import { OUTSIDE_WINDOW_NOTE_PREFIX } from "@/graph/nudge";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import type { TenantContext } from "@/lib/tenancy";
import { createAgent, getAgent, updateAgent } from "@/modules/agents/service";
import { outOfHoursNote } from "@/modules/availability/away";
import {
  armResumeAtOpening,
  openForTeamDedupeKey,
  owedResumeAt,
  RESUME_SPREAD_MS,
  resumeDedupeKey,
  resumeRunAt,
  retimeResumesOfAgents,
} from "@/modules/availability/resume";
import {
  RESUME_NOT_AUTHORIZED_NOTE,
  RESUME_PROACTIVE_LIMIT_NOTE,
  RESUME_WINDOW_OPENED_NOTE,
  resumeAtOpeningHandler,
} from "@/modules/availability/resume-job";
import { parseSchedule } from "@/modules/business-hours/hours";
import {
  deleteBusinessHours,
  updateBusinessHours,
} from "@/modules/business-hours/service";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import {
  processChatwootDelivery,
  runResolutionHooks,
} from "@/modules/chatwoot/webhook";
import { heldConversationsKey } from "@/modules/conversations/held";
import { heldConversationsHandler } from "@/modules/conversations/held-job";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { clearSpendCeilingFlights } from "@/modules/spend-ceiling/notice";
import { dbProbeFailed } from "@/tests/db-gate";
import { outboundUrl } from "@/tests/utils/outbound";
import {
  dropReengageWorld,
  fakeModel,
  REPLY,
  type ReengageWorld,
  reengageCtx,
  seedReengageConversation,
  seedReengageWorld,
} from "../utils/reengage";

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

const TZ = "America/Sao_Paulo";
const ALL_DAY = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
  day,
  start: "00:00",
  end: "23:59",
}));
// Weekdays 08:00 to 18:00.
const OFFICE = [1, 2, 3, 4, 5].map((day) => ({
  day,
  start: "08:00",
  end: "18:00",
}));

function localDate(days: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(Date.now() + days * 86_400_000));
}
// Closed today and tomorrow, whatever the minute the test runs at.
const closedNow = () => [
  { date: localDate(0), dateEnd: localDate(1), label: "Recesso", ranges: [] },
];

describe("resumeRunAt", () => {
  const office = parseSchedule({ windows: OFFICE, timezone: TZ });
  // Friday 22:00 in São Paulo.
  const friday = new Date("2026-12-12T01:00:00Z");
  const monday8 = new Date("2026-12-14T11:00:00Z").getTime();

  test("lands inside the first minutes of the next opening, not on one instant", () => {
    const at = Array.from({ length: 200 }, (_, i) => {
      const d = resumeRunAt(office, friday, `1:1:${i}`);
      if (!d) throw new Error("the schedule opens on Monday");
      return d.getTime();
    });
    expect(Math.min(...at)).toBeGreaterThanOrEqual(monday8);
    expect(Math.max(...at)).toBeLessThan(monday8 + RESUME_SPREAD_MS);
    const perMinute = new Map<number, number>();
    for (const t of at) {
      const m = Math.floor((t - monday8) / 60_000);
      perMinute.set(m, (perMinute.get(m) ?? 0) + 1);
    }
    expect(perMinute.size).toBe(5);
    expect(Math.max(...perMinute.values())).toBeLessThan(80);
  });

  test("the same conversation keeps its place", () => {
    expect(resumeRunAt(office, friday, "1:1:7")).toEqual(
      resumeRunAt(office, friday, "1:1:7"),
    );
  });

  test("an opening shorter than the spread is taken at its start", () => {
    const blink = parseSchedule({
      windows: [{ day: 1, start: "08:00", end: "08:01" }],
      timezone: TZ,
    });
    const at = Array.from({ length: 50 }, (_, i) =>
      resumeRunAt(blink, friday, `1:1:${i}`)?.getTime(),
    );
    for (const t of at) expect((t ?? 0) - monday8).toBeLessThan(60_000);
    expect(at).toContain(monday8);
  });

  test("a schedule that never opens has no instant", () => {
    const never = parseSchedule({
      windows: ALL_DAY,
      exceptions: [
        { date: "2026-01-01", dateEnd: "2029-12-31", label: "x", ranges: [] },
      ],
      timezone: TZ,
    });
    expect(resumeRunAt(never, friday, "1:1:1")).toBeNull();
  });
});

// Records every message the turn hands the model.
class ReadingModel extends BaseChatModel {
  read = "";
  constructor() {
    super({});
  }
  _llmType() {
    return "fake-reading";
  }
  override bindTools(_tools: BindToolsInput[]) {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.read += JSON.stringify(messages.map((m) => m.content));
    return { generations: [{ text: REPLY, message: new AIMessage(REPLY) }] };
  }
}

interface Msg {
  id: number;
  content: string;
  message_type: number;
  private: boolean;
  created_at?: number;
  sender?: { id: number; type: string };
  content_attributes?: object;
}
const customer = (id: number, content: string): Msg => ({
  id,
  content,
  message_type: 0,
  private: false,
});

// A Chatwoot of one conversation: its thread, who holds it, and everything written to it.
class FakeChatwoot {
  messages: Msg[] = [];
  live = {
    status: "pending",
    assigneeType: null as string | null,
    assigneeId: null as number | null,
  };
  down = false;
  // What the customer sees, and the hand-over, in order.
  log: string[] = [];
  sent: string[] = [];
  notes: string[] = [];
  toggled: string[] = [];
  failSends = false;
  failNotes = false;
  failToggles = false;
  constructor(readonly convId: number) {}
  make = async (): Promise<ChatwootClient> =>
    ({
      getMessages: async (_c: number, o?: { after?: number }) => ({
        payload: this.messages.filter((m) => m.id > (o?.after ?? 0)),
      }),
      getConversation: async () => {
        if (this.down) throw new Error("chatwoot is down");
        return {
          id: this.convId,
          status: this.live.status,
          inbox_id: 7,
          last_activity_at: Math.floor(Date.now() / 1000),
          updated_at: Date.now() / 1000,
          meta: {
            assignee_type: this.live.assigneeType,
            assignee: this.live.assigneeId
              ? { id: this.live.assigneeId, name: "X" }
              : null,
          },
        };
      },
      sendMessage: async (_c: number, content: string) => {
        if (this.failSends) throw new Error("send refused");
        this.sent.push(content);
        this.log.push("send");
        return { id: 9000 + this.sent.length };
      },
      sendPrivateNote: async (_c: number, content: string) => {
        if (this.failNotes) throw new Error("note refused");
        this.notes.push(content);
        return { id: 9500 + this.notes.length };
      },
      toggleStatus: async (_c: number, status: string) => {
        if (this.failToggles) throw new Error("toggle refused");
        this.toggled.push(status);
        this.log.push(status);
        this.live = { ...this.live, status };
        return {};
      },
      toggleTyping: async (_c: number, on: boolean) => {
        if (on) this.log.push("typing");
        return {};
      },
      markRead: async (_c: number, ids: number[]) => {
        this.log.push(`read ${ids.join(",")}`);
        return {};
      },
      getAccountLocale: async () => "pt_BR",
    }) as unknown as ChatwootClient;
}

describe.skipIf(!dbUp)("answering at the opening", () => {
  let world: ReengageWorld;
  let tenantId = 0n;
  let hoursId = 0n;
  let seq = 0;
  const ctx = (): TenantContext => reengageCtx(world);
  const BASE_SETTINGS = {
    debounce: { enabled: false },
    split: { enabled: false },
    availability: { outOfHoursAction: "answer_at_opening" },
  };

  beforeAll(async () => {
    world = await seedReengageWorld(suDb, `resume-${process.pid}`);
    tenantId = world.tenantId;
    hoursId = (
      await suDb.businessHours.create({
        data: { tenantId, name: "Atendimento", timezone: TZ, windows: ALL_DAY },
        select: { id: true },
      })
    ).id;
  });
  beforeEach(async () => {
    seq += 1;
    clearSpendCeilingFlights();
    await setAgent({});
    await setHours([]);
  });
  afterEach(async () => {
    await suDb.schedulerJob.deleteMany({ where: { tenantId } });
  });
  afterAll(async () => {
    if (tenantId) {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await suDb.agent.updateMany({
        where: { tenantId },
        data: { businessHoursId: null },
      });
      await suDb.businessHours.deleteMany({ where: { tenantId } });
      await dropReengageWorld(suDb, tenantId);
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  const setAgent = (over: {
    enabled?: boolean;
    mode?: string;
    settings?: Record<string, unknown>;
  }) =>
    suDb.agent.update({
      where: { id: world.agentId },
      data: {
        enabled: over.enabled ?? true,
        mode: over.mode ?? "production",
        businessHoursId: hoursId,
        settings: { ...BASE_SETTINGS, ...over.settings } as object,
      },
    });
  const setHours = (exceptions: object[], windows: object[] = ALL_DAY) =>
    suDb.businessHours.update({
      where: { id: hoursId },
      data: { exceptions, windows },
    });

  // A conversation the closed schedule silenced: message 10 dispensed, the mark past it.
  async function silenced(
    messages: Msg[] = [customer(10, "vocês entregam no sábado?")],
    over: Parameters<typeof seedReengageConversation>[3] = {},
  ) {
    const convId = 2000 + seq;
    const last = Math.max(...messages.map((m) => m.id));
    const id = await seedReengageConversation(suDb, world, convId, {
      lastHandledMessageId: last,
      ...over,
    });
    await suDb.conversation.update({
      where: { id },
      data: {
        replyClaimFloorMessageId: 5,
        lastInboundAt: new Date(Date.now() - 3 * 3_600_000),
      },
    });
    await suDb.replyDispensal.create({
      data: {
        tenantId,
        conversationId: id,
        fromMessageId: messages[0] ? messages[0].id - 1 : 9,
        toMessageId: last,
      },
    });
    const cw = new FakeChatwoot(convId);
    cw.messages = [...messages];
    const threadId = `${tenantId}:${world.instanceId}:${convId}`;
    return { id, convId, cw, threadId };
  }
  type Night = Awaited<ReturnType<typeof silenced>>;

  async function claimed(
    night: Night,
    over: { since?: number; attempts?: number; payload?: object } = {},
  ): Promise<ClaimedJob> {
    const data = {
      status: "CLAIMED" as const,
      runAt: new Date(),
      claimedAt: new Date(),
      attempts: over.attempts ?? 0,
      payload: {
        threadId: night.threadId,
        agentId: String(world.agentId),
        sinceMessageId: over.since ?? 10,
        ...over.payload,
      },
    };
    const key = {
      tenantId,
      kind: "RESUME_AT_OPENING" as const,
      dedupeKey: resumeDedupeKey(night.threadId),
    };
    const row = await suDb.schedulerJob.upsert({
      where: { tenantId_kind_dedupeKey: key },
      create: { ...key, ...data },
      update: data,
    });
    return {
      id: row.id,
      tenantId,
      kind: "RESUME_AT_OPENING",
      dedupeKey: row.dedupeKey,
      payload: row.payload as Record<string, unknown>,
      attempts: row.attempts,
      claimSeq: row.claimSeq,
    };
  }
  const open = async (
    night: Night,
    job?: ClaimedJob,
    deps: Parameters<typeof resumeAtOpeningHandler>[2] = {},
  ) =>
    resumeAtOpeningHandler(job ?? (await claimed(night)), appDb, {
      makeModel: fakeModel,
      makeClient: night.cw.make,
      checkpointer: new MemorySaver(),
      ...deps,
    });

  test("the silenced messages get one reply, which reads all of them", async () => {
    const night = await silenced([
      customer(10, "vocês entregam no sábado?"),
      customer(11, "é para o bairro Centro"),
    ]);
    const model = new ReadingModel();
    const res = await open(night, undefined, { makeModel: () => model });
    expect(res).toEqual({ outcome: "done" });
    expect(night.cw.sent).toEqual([REPLY]);
    const seen = model.read;
    expect(seen).toContain("entregam no sábado");
    expect(seen).toContain("bairro Centro");
    // A second run of the same night has nothing left to answer.
    await open(night);
    expect(night.cw.sent).toEqual([REPLY]);
    // No operator pressed anything.
    expect(
      await suDb.auditLog.count({
        where: { tenantId, action: "conversation.reengage" },
      }),
    ).toBe(0);
  });

  test("the agent's own away message does not count as an answer", async () => {
    const night = await silenced();
    night.cw.messages.push({
      id: 12,
      content: "Estamos fechados.",
      message_type: 1,
      private: false,
      sender: { id: 9, type: "agent_bot" },
    });
    await open(night);
    expect(night.cw.sent).toEqual([REPLY]);
  });

  test("a message older than the silence is not answered with it", async () => {
    const night = await silenced([customer(10, "bom dia")]);
    night.cw.messages.unshift(customer(8, "pergunta de outro dia"));
    const model = new ReadingModel();
    await open(night, undefined, { makeModel: () => model });
    expect(night.cw.sent).toEqual([REPLY]);
    expect(model.read).not.toContain("outro dia");
  });

  test("a person who answered closes it, and what the customer asked after is still owed", async () => {
    const night = await silenced();
    night.cw.messages.push({
      id: 11,
      content: "Oi, sou a Ana, entregamos sim.",
      message_type: 1,
      private: false,
      sender: { id: 3, type: "user" },
    });
    await open(night);
    expect(night.cw.sent).toEqual([]);
    night.cw.messages.push(customer(12, "e no domingo?"));
    const model = new ReadingModel();
    await open(night, undefined, { makeModel: () => model });
    expect(night.cw.sent).toEqual([REPLY]);
  });

  test("a turn that already answered after the opening closes it", async () => {
    const night = await silenced();
    night.cw.messages.push(customer(20, "oi?"));
    await suDb.messageReplyClaim.create({
      data: {
        tenantId,
        conversationId: night.id,
        messageId: 20,
        reason: "CLAIMED",
      },
    });
    await open(night);
    expect(night.cw.sent).toEqual([]);
  });

  test("Chatwoot's own word on who holds it wins over a stale mirror", async () => {
    for (const live of [
      { status: "open", assigneeType: "User", assigneeId: 3 },
      { status: "resolved", assigneeType: null, assigneeId: null },
      { status: "pending", assigneeType: "AgentBot", assigneeId: 77 },
    ]) {
      seq += 1;
      const night = await silenced();
      night.cw.live = live;
      const model = new ReadingModel();
      expect(await open(night, undefined, { makeModel: () => model })).toEqual({
        outcome: "done",
      });
      expect(night.cw.sent).toEqual([]);
      expect(model.read).toBe("");
    }
  });

  test("a Chatwoot that does not answer fails the run, for the job to retry", async () => {
    const night = await silenced();
    night.cw.down = true;
    await expect(open(night)).rejects.toThrow("chatwoot is down");
    expect(night.cw.sent).toEqual([]);
  });

  test("the agent and the setting are asked again when the hour comes", async () => {
    const off: Parameters<typeof setAgent>[0][] = [
      { enabled: false },
      { mode: "monitoring" },
      { mode: "test" },
      { settings: { availability: { outOfHoursAction: "note_only" } } },
      { settings: { availability: { outOfHoursAction: "open_for_team" } } },
    ];
    for (const over of off) {
      seq += 1;
      await setAgent(over);
      const night = await silenced();
      expect(await open(night)).toEqual({ outcome: "done" });
      expect(night.cw.sent).toEqual([]);
      expect(night.cw.notes).toEqual([]);
    }
  });

  test("a test-mode agent answers the conversation it was activated in", async () => {
    await setAgent({ mode: "test" });
    const night = await silenced();
    await suDb.conversation.update({
      where: { id: night.id },
      data: { testActivatedAt: new Date() },
    });
    await open(night);
    expect(night.cw.sent).toEqual([REPLY]);
  });

  test("another agent on the inbox does not answer for the first one", async () => {
    const night = await silenced();
    const job = await claimed(night, {
      payload: { agentId: String(world.agentId + 1_000_000n) },
    });
    expect(await open(night, job)).toEqual({ outcome: "done" });
    expect(night.cw.sent).toEqual([]);
  });

  test("a try that had acted when the inbox's agent changed is opened for the team, not run again", async () => {
    const night = await silenced();
    await suDb.conversation.update({
      where: { id: night.id },
      data: { cutAfterAction: true },
    });
    const model = new ReadingModel();
    expect(await open(night, undefined, { makeModel: () => model })).toEqual({
      outcome: "done",
    });
    expect(night.cw.live.status).toBe("open");
    expect(model.read).toBe("");
    expect(night.cw.sent).toEqual([]);
  });

  test("the promise of an agent that left the inbox outlives the pass over the change, which reads it", async () => {
    const night = await silenced();
    const { inboxId } = await suDb.conversation.findUniqueOrThrow({
      where: { id: night.id },
      select: { inboxId: true },
    });
    const pass = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "HELD_CONVERSATIONS",
        dedupeKey: heldConversationsKey(inboxId as bigint),
        runAt: new Date(),
        payload: { inboxId: String(inboxId) },
      },
    });
    const left = { payload: { agentId: String(world.agentId + 1_000_000n) } };
    expect((await open(night, await claimed(night, left))).outcome).toBe(
      "reschedule",
    );
    await suDb.schedulerJob.update({
      where: { id: pass.id },
      data: { status: "DONE" },
    });
    expect(await open(night, await claimed(night, left))).toEqual({
      outcome: "done",
    });
    expect(night.cw.sent).toEqual([]);
  });

  test("a schedule that is closed again waits for its next opening", async () => {
    await setHours(closedNow());
    const night = await silenced();
    const res = await open(night);
    expect(night.cw.sent).toEqual([]);
    if (res.outcome !== "reschedule") throw new Error("expected a reschedule");
    expect(res.runAt.getTime()).toBeGreaterThan(Date.now());
  });

  test("a turn that met the agent open and chose silence settles the night too; the gate's own silence does not", async () => {
    const heard = async (createdAt: Date) => {
      seq += 1;
      const night = await silenced();
      night.cw.messages.push(customer(20, "obrigado, já resolvi"));
      await suDb.replyDispensal.create({
        data: {
          tenantId,
          conversationId: night.id,
          fromMessageId: 19,
          toMessageId: 20,
          createdAt,
        },
      });
      await open(
        night,
        await claimed(night, { payload: { lastSilencedId: 10 } }),
      );
      return night.cw.sent;
    };
    expect(await heard(new Date())).toEqual([]);
    // Dispensed while the schedule was closed.
    await setHours([{ date: localDate(-1), label: "x", ranges: [] }]);
    expect(await heard(new Date(`${localDate(-1)}T15:00:00Z`))).toEqual([
      REPLY,
    ]);
  });

  test("a button tap a fixed action took after the opening is not an answer to the night", async () => {
    const night = await silenced();
    night.cw.messages.push({
      ...customer(20, "Confirmar"),
      content_attributes: {
        in_reply_to: 19,
        button_reply: { type: "button_reply", id: "0", title: "Confirmar" },
      },
    });
    const integration = await suDb.integrationInstance.create({
      data: { tenantId, catalogType: "GENERIC", name: `erp-${seq}` },
    });
    const definition = await suDb.proactiveMessageDefinition.create({
      data: {
        tenantId,
        agentId: world.agentId,
        key: `lembrete-${process.pid}-${seq}`,
        name: "Lembrete",
        template: {},
        options: [],
      },
    });
    const delivery = await suDb.inboundDelivery.create({
      data: {
        tenantId,
        integrationInstanceId: integration.id,
        dedupeKey: `tap-${process.pid}-${seq}`,
        payload: {},
      },
    });
    const dispatch = await suDb.proactiveDispatch.create({
      data: {
        tenantId,
        integrationInstanceId: integration.id,
        definitionId: definition.id,
        definitionKey: definition.key,
        eventId: `ev-${process.pid}-${seq}`,
        inboundDeliveryId: delivery.id,
        status: "sent",
        chatwootInstanceId: world.instanceId,
        chatwootConversationId: night.convId,
        chatwootMessageId: 19,
        conversationId: night.id,
      },
    });
    await suDb.proactiveTap.create({
      data: {
        tenantId,
        dispatchId: dispatch.id,
        chatwootInstanceId: world.instanceId,
        chatwootMessageId: 20,
        optionIndex: 0,
        optionText: "Confirmar",
        behavior: "action",
        outcome: "ran",
      },
    });
    await suDb.messageReplyClaim.create({
      data: {
        tenantId,
        conversationId: night.id,
        messageId: 20,
        reason: "DISPENSED",
      },
    });
    const model = new ReadingModel();
    await open(
      night,
      await claimed(night, { payload: { lastSilencedId: 10 } }),
      { makeModel: () => model },
    );
    expect(night.cw.sent).toEqual([REPLY]);
    expect(model.read).toContain("entregam no sábado");
  });

  test("a note Chatwoot refuses brings the run back to say it", async () => {
    await setAgent({
      settings: {
        contactAuth: {
          enabled: true,
          mode: "always",
          handoffEnabled: false,
          rules: [{ kind: "label", label: "vip", effect: "require" }],
        },
      },
    });
    for (const past of [false, true]) {
      seq += 1;
      const night = await silenced();
      const both = async () => {
        night.cw.failNotes = true;
        await expect(open(night)).rejects.toThrow("note refused");
        night.cw.failNotes = false;
        await open(night, await claimed(night, { attempts: 1 }));
      };
      if (past) await pastTheWindow(night, both);
      else await both();
      expect(night.cw.notes).toEqual([RESUME_NOT_AUTHORIZED_NOTE]);
      expect(night.cw.toggled).toEqual([]);
    }
  });

  test("a job retired by /reset while it runs sends nothing", async () => {
    const night = await silenced();
    const job = await claimed(night);
    await suDb.schedulerJob.update({
      where: { id: job.id },
      data: { claimSeq: { increment: 1 } },
    });
    await open(night, job);
    expect(night.cw.sent).toEqual([]);
  });

  test("a contact the gate refuses is not answered, and the team is told", async () => {
    await setAgent({
      settings: {
        contactAuth: {
          enabled: true,
          mode: "always",
          rules: [{ kind: "label", label: "vip", effect: "require" }],
        },
      },
    });
    const night = await silenced();
    await open(night);
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.notes).toEqual([RESUME_NOT_AUTHORIZED_NOTE]);
  });

  // The endpoint is asked about the contact's phone, so these conversations have one.
  const knownContact = async () => {
    const { id } = await suDb.contact.create({
      data: {
        tenantId,
        chatwootInstanceId: world.instanceId,
        chatwootContactId: 700_000 + seq,
        phone: `+55119${String(80_000_000 + seq)}`,
      },
      select: { id: true },
    });
    return { contactId: id };
  };
  const authSettings = (extra: Record<string, unknown> = {}) => ({
    ...extra,
    contactAuth: {
      enabled: true,
      mode: "always",
      handoffEnabled: false,
      url: outboundUrl("/check"),
    },
  });
  const endpoint = (status: number, body: object) =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

  test("an authorization check that does not answer is retried, never read as a refusal", async () => {
    await setAgent({ settings: authSettings() });
    for (const closedWindow of [false, true]) {
      seq += 1;
      const night = await silenced(undefined, await knownContact());
      const run = () =>
        open(night, undefined, { contactAuthFetch: endpoint(503, {}) });
      if (closedWindow)
        await pastTheWindow(night, async () => {
          await expect(run()).rejects.toThrow("did not answer");
        });
      else await expect(run()).rejects.toThrow("did not answer");
      expect(night.cw.sent).toEqual([]);
      expect(night.cw.notes).toEqual([]);
    }
  });

  // An official WhatsApp conversation whose last inbound is older than the window.
  async function pastTheWindow(night: Night, fn: () => Promise<void>) {
    await suDb.inbox.update({
      where: { id: world.inboxDbId },
      data: { channelType: "Channel::Whatsapp", provider: "whatsapp_cloud" },
    });
    try {
      await suDb.conversation.update({
        where: { id: night.id },
        data: { lastInboundAt: new Date(Date.now() - 40 * 3_600_000) },
      });
      await fn();
    } finally {
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { channelType: null, provider: null },
      });
    }
  }

  async function overCeiling(fn: () => Promise<void>) {
    await suDb.tenant.update({
      where: { id: tenantId },
      data: {
        settings: {
          spendCeiling: {
            enabled: true,
            monthlyInboxUsd: 1,
            handoffOnCeiling: true,
            overCeilingMessage: "Já chamo alguém.",
          },
        },
      },
    });
    const now = new Date();
    await suDb.spendCostSnapshot.create({
      data: {
        tenantId,
        source: "inbox",
        monthStart: new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        ),
        costUsd: 5,
        polledAt: now,
      },
    });
    try {
      await fn();
    } finally {
      await suDb.tenant.update({
        where: { id: tenantId },
        data: { settings: {} },
      });
      await suDb.spendCostSnapshot.deleteMany({ where: { tenantId } });
    }
  }

  test("over the spend ceiling the conversation gets what a live turn gives it", async () => {
    await overCeiling(async () => {
      const night = await silenced();
      await open(night);
      expect(night.cw.sent).toEqual(["Já chamo alguém."]);
      expect(night.cw.toggled).toEqual(["open"]);
      expect(night.cw.notes.length).toBe(1);
      expect(night.cw.notes[0]).toContain("limite de gasto");
    });
  });

  test("past WhatsApp's 24 hours without a template, the team gets the conversation, with no model call", async () => {
    const night = await silenced();
    await pastTheWindow(night, async () => {
      expect(
        await open(night, undefined, {
          makeModel: () => {
            throw new Error("no model runs here");
          },
        }),
      ).toEqual({ outcome: "done" });
    });
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes).toEqual([RESUME_WINDOW_OPENED_NOTE]);
  });

  test("past the window, an opening Chatwoot refuses is tried again; an agent in test mode opens nothing", async () => {
    const night = await silenced();
    await pastTheWindow(night, async () => {
      night.cw.failToggles = true;
      await expect(open(night)).rejects.toThrow("could not be opened");
      expect(night.cw.notes).toEqual([]);
      night.cw.failToggles = false;
      await open(night, await claimed(night, { attempts: 1 }));
      expect(night.cw.toggled).toEqual(["open"]);
      expect(night.cw.notes).toEqual([RESUME_WINDOW_OPENED_NOTE]);

      seq += 1;
      await setAgent({ mode: "test" });
      const tried = await silenced();
      await suDb.conversation.update({
        where: { id: tried.id },
        data: {
          testActivatedAt: new Date(),
          lastInboundAt: new Date(Date.now() - 40 * 3_600_000),
        },
      });
      await open(tried);
      expect(tried.cw.toggled).toEqual([]);
      expect(tried.cw.notes).toEqual([`${OUTSIDE_WINDOW_NOTE_PREFIX}${REPLY}`]);
    });
  });

  test("past the window, a refused contact is kept from the team only with the hand-off of refused contacts off", async () => {
    for (const [handoffEnabled, notes, toggled] of [
      [false, [RESUME_NOT_AUTHORIZED_NOTE], []],
      [true, [RESUME_WINDOW_OPENED_NOTE], ["open"]],
    ] as const) {
      seq += 1;
      const { contactAuth } = authSettings();
      await setAgent({
        settings: { contactAuth: { ...contactAuth, handoffEnabled } },
      });
      const night = await silenced(undefined, await knownContact());
      await pastTheWindow(night, async () => {
        await open(night, undefined, {
          contactAuthFetch: endpoint(200, { authorized: false }),
        });
      });
      expect(night.cw.notes).toEqual([...notes]);
      expect(night.cw.toggled).toEqual([...toggled]);
    }
  });

  test("past the window, an agent whose model credential is gone fails at once, and says so", async () => {
    await setAgent({
      settings: { serviceWindow: { templateName: "retomada" } },
    });
    const where = { id: world.agentId };
    const { modelConfig } = await suDb.agent.findUniqueOrThrow({
      where,
      select: { modelConfig: true },
    });
    const night = await silenced();
    try {
      await suDb.agent.update({
        where,
        data: {
          modelConfig: {
            ...(modelConfig as object),
            credentialRef: "vault:999999999",
          },
        },
      });
      await pastTheWindow(night, async () => {
        await expect(open(night)).rejects.toBeInstanceOf(
          ModelCredentialUnavailableError,
        );
      });
    } finally {
      await suDb.agent.update({
        where,
        data: { modelConfig: modelConfig as object },
      });
    }
    expect(night.cw.sent).toEqual([]);
  });

  test("past the window, a proactive limit already reached is said on the conversation", async () => {
    await setAgent({
      settings: {
        limits: { maxProactivePerDay: 1 },
        serviceWindow: { templateName: "retomada" },
      },
    });
    const night = await silenced();
    await suDb.agentTurnDelivery.create({
      data: { tenantId, conversationId: night.id, proactive: true },
    });
    await pastTheWindow(night, async () => {
      expect(await open(night)).toEqual({ outcome: "done" });
    });
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.notes).toEqual([RESUME_PROACTIVE_LIMIT_NOTE]);
  });

  test("a run that died between the claim and the send goes to the team, once the claim has settled", async () => {
    const claim = (night: Night, minutesAgo: number) =>
      suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: night.id,
          messageId: 10,
          reason: "CLAIMED",
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
        },
      });
    const ours = (id: number, minutesAgo: number): Msg => ({
      id,
      content: "Estamos fechados.",
      message_type: 1,
      private: false,
      created_at: Math.floor(Date.now() / 1000 - minutesAgo * 60),
      sender: { id: 9, type: "agent_bot" },
    });

    const night = await silenced();
    // The night's away message and a tool's acknowledgement are ours, and neither is the reply.
    night.cw.messages.push(ours(11, 600), ours(12, 10.2));
    await claim(night, 1);
    const early = await open(night, await claimed(night, { attempts: 1 }));
    if (early.outcome !== "reschedule")
      throw new Error("expected a reschedule");
    expect(early.payloadPatch).toEqual({ unsent: true });
    expect(night.cw.notes).toEqual([]);
    await suDb.messageReplyClaim.updateMany({
      where: { conversationId: night.id },
      data: { createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    // The wait gave the job its attempts back.
    await open(night, await claimed(night, { payload: { unsent: true } }));
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes[0]).toContain("não conseguiu responder");

    // An error older than the claim is another attempt's, and says nothing about this reply.
    seq += 1;
    const delivering = await silenced();
    await suDb.conversation.update({
      where: { id: delivering.id },
      data: {
        lastError: "x",
        lastErrorAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    await claim(delivering, 1);
    const wait = await open(
      delivering,
      await claimed(delivering, { attempts: 1 }),
    );
    expect(wait.outcome).toBe("reschedule");
    expect(delivering.cw.notes).toEqual([]);

    seq += 1;
    const replied = await silenced();
    await claim(replied, 10);
    replied.cw.messages.push(ours(12, 9));
    await open(replied, await claimed(replied, { attempts: 1 }));
    expect(replied.cw.notes).toEqual([]);
    expect(replied.cw.toggled).toEqual([]);

    // A reply the channel refused is still the reply, whatever became of its resend.
    seq += 1;
    const refused = await silenced();
    await claim(refused, 10);
    refused.cw.messages.push(ours(12, 9), {
      ...ours(13, 8),
      content_attributes: { fazer_ai_send_id: "channel-resend:12" },
    });
    await open(refused, await claimed(refused, { attempts: 1 }));
    expect(refused.cw.toggled).toEqual([]);

    // A button's fixed answer, a proactive template and the resend of an older message can leave after
    // the claim, and reply to nothing.
    for (const sendId of [
      "proactive-tap:7:x",
      "proactive:7:x",
      "channel-resend:9",
      "reply:k:media-fallback:9",
    ]) {
      seq += 1;
      const unanswered = await silenced();
      await claim(unanswered, 10);
      unanswered.cw.messages.push({
        ...ours(12, 9),
        content_attributes: { fazer_ai_send_id: sendId },
      });
      await open(unanswered, await claimed(unanswered, { attempts: 1 }));
      expect(unanswered.cw.toggled).toEqual(["open"]);
    }

    // Neither does a message the platform sent, under a user's token or the bot's own.
    for (const sender of [
      { id: 3, type: "user" },
      { id: 9, type: "agent_bot" },
    ]) {
      seq += 1;
      const noticed = await silenced();
      await claim(noticed, 10);
      noticed.cw.messages.push({
        ...ours(12, 9),
        sender,
        content_attributes: { fazer_ai_platform_sent: true },
      });
      await open(noticed, await claimed(noticed, { attempts: 1 }));
      expect(noticed.cw.toggled).toEqual(["open"]);
    }
  });

  test("the claim is dated when the opening takes it, not when the gate silenced the message", async () => {
    const night = await silenced();
    await suDb.messageReplyClaim.create({
      data: {
        tenantId,
        conversationId: night.id,
        messageId: 10,
        reason: "DISPENSED",
        createdAt: new Date(Date.now() - 10 * 3_600_000),
      },
    });
    const startedAt = Date.now();
    await open(night);
    const row = await suDb.messageReplyClaim.findFirstOrThrow({
      where: { conversationId: night.id, messageId: 10 },
    });
    expect(row.reason).toBe("CLAIMED");
    expect(row.createdAt.getTime()).toBeGreaterThan(startedAt - 5_000);
  });

  test("a hand-over that did not happen is tried again", async () => {
    const claimedAndUnsent = async (
      over: Parameters<typeof silenced>[1] = {},
    ) => {
      const night = await silenced(undefined, over);
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: night.id,
          messageId: 10,
          reason: "CLAIMED",
          createdAt: new Date(Date.now() - 10 * 60_000),
        },
      });
      return night;
    };
    const again = { attempts: 1 };

    // Chatwoot takes neither the status nor the note.
    const refused = await claimedAndUnsent();
    refused.cw.failNotes = true;
    refused.cw.failToggles = true;
    await expect(open(refused, await claimed(refused, again))).rejects.toThrow(
      "could not be handed over",
    );
    // The next tries come past the claim on the status, inside the window of the first one's note, which
    // does not make them a hand-over.
    const later = () =>
      suDb.conversation.update({
        where: { id: refused.id },
        data: { statusClaimUntil: new Date(Date.now() - 1_000) },
      });
    await later();
    await expect(open(refused, await claimed(refused, again))).rejects.toThrow(
      "still the bot's",
    );
    refused.cw.failToggles = false;
    await later();
    expect(await open(refused, await claimed(refused, again))).toEqual({
      outcome: "done",
    });
    expect(refused.cw.toggled).toEqual(["open"]);

    // Chatwoot takes the note and refuses the status: said, and still the bot's.
    seq += 1;
    const noted = await claimedAndUnsent();
    noted.cw.failToggles = true;
    await expect(open(noted, await claimed(noted, again))).rejects.toThrow(
      "still the bot's",
    );
    expect(noted.cw.notes).toHaveLength(1);
    noted.cw.failToggles = false;
    await suDb.conversation.update({
      where: { id: noted.id },
      data: { statusClaimUntil: new Date(Date.now() - 1_000) },
    });
    await open(noted, await claimed(noted, again));
    expect(noted.cw.toggled).toEqual(["open"]);

    // A turn of the same contact is running: the run comes back, and gives up after a bounded wait.
    seq += 1;
    const busy = await claimedAndUnsent();
    markTurnInFlight(busy.threadId);
    try {
      const wait = await open(busy, await claimed(busy, again));
      if (wait.outcome !== "reschedule")
        throw new Error("expected a reschedule");
      expect(wait.payloadPatch).toEqual({ unsent: true, waits: 1 });
      await expect(
        open(busy, await claimed(busy, { ...again, payload: { waits: 40 } })),
      ).rejects.toThrow("stayed unavailable");
    } finally {
      clearTurnInFlight(busy.threadId);
    }
    expect(busy.cw.toggled).toEqual([]);
    await open(busy, await claimed(busy, { payload: { unsent: true } }));
    expect(busy.cw.toggled).toEqual(["open"]);
    expect(busy.cw.notes[0]).toContain("não conseguiu responder");
  });

  test("a send that failed after the claim goes to the team on the next run", async () => {
    const night = await silenced();
    night.cw.failSends = true;
    await expect(open(night)).rejects.toThrow();
    const row = await suDb.conversation.findUniqueOrThrow({
      where: { id: night.id },
      select: { lastError: true },
    });
    expect(row.lastError).not.toBeNull();
    night.cw.failSends = false;
    const job = await claimed(night, { attempts: 1 });
    expect(await open(night, job)).toEqual({ outcome: "done" });
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes[0]).toContain("não conseguiu responder");
  });

  test("several messages arm one row, which keeps the first one owed", async () => {
    await setHours(closedNow());
    const hours = parseSchedule({
      windows: ALL_DAY,
      exceptions: closedNow(),
      timezone: TZ,
    });
    const night = await silenced();
    const arm = (messageId: number) =>
      armResumeAtOpening({
        tenantId,
        threadId: night.threadId,
        agentId: world.agentId,
        messageId,
        hours,
        now: new Date(),
        base: appDb,
      });
    // At once, as two deliveries of one conversation are processed.
    await Promise.all([arm(12), arm(11)]);
    // The one that came first may be processed last.
    await arm(10);
    await arm(13);
    const rows = await suDb.schedulerJob.findMany({
      where: { tenantId, kind: "RESUME_AT_OPENING" },
    });
    expect(rows.length).toBe(1);
    expect(rows[0]?.payload).toMatchObject({ sinceMessageId: 10 });
    // Once that night is settled, the next one owes only its own messages.
    await suDb.schedulerJob.updateMany({
      where: { tenantId },
      data: { status: "DONE" },
    });
    await arm(30);
    const next = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId, kind: "RESUME_AT_OPENING" },
    });
    expect(next.status).toBe("PENDING");
    expect(next.payload).toMatchObject({ sinceMessageId: 30 });
  });

  test("a schedule that opens earlier, or goes away, brings the answer forward", async () => {
    const pending = async (night: Night) => {
      const job = await claimed(night);
      await suDb.schedulerJob.update({
        where: { id: job.id },
        data: { status: "PENDING", runAt: new Date(Date.now() + 86_400_000) },
      });
      return job.id;
    };
    const dueSoon = async (id: bigint) => {
      const row = await suDb.schedulerJob.findUniqueOrThrow({ where: { id } });
      return row.runAt.getTime() < Date.now() + RESUME_SPREAD_MS + 1000;
    };
    await setHours(closedNow());
    let id = await pending(await silenced());
    expect(await dueSoon(id)).toBe(false);
    await updateBusinessHours(ctx(), hoursId, { exceptions: [] }, appDb);
    expect(await dueSoon(id)).toBe(true);

    seq += 1;
    id = await pending(await silenced());
    await updateAgent(ctx(), world.agentId, { businessHoursId: null }, appDb);
    expect(await dueSoon(id)).toBe(true);

    seq += 1;
    const other = await suDb.businessHours.create({
      data: { tenantId, name: "Outro", timezone: TZ, windows: OFFICE },
    });
    await suDb.agent.update({
      where: { id: world.agentId },
      data: { businessHoursId: other.id },
    });
    id = await pending(await silenced());
    await deleteBusinessHours(ctx(), other.id, appDb);
    expect(await dueSoon(id)).toBe(true);
  });

  // Through the receiver: what arms, and what the operator is told.
  async function deliver(
    night: Night,
    messageId: number,
    event = "message_created",
    channel = "Channel::WebWidget",
    contactAuthFetch?: typeof fetch,
  ) {
    const n = normalizeChatwootEvent({
      event,
      id: messageId,
      content: "olá, tem alguém aí?",
      message_type: "incoming",
      private: false,
      conversation: {
        id: night.convId,
        inbox_id: 7,
        status: "pending",
        contact_inbox: { id: 77_000 + night.convId },
        meta: {
          assignee_type: null,
          assignee: null,
          sender: { id: 701, name: "Cliente", phone_number: "+5511988880000" },
        },
        channel,
        last_activity_at: Math.floor(Date.now() / 1000),
      },
    });
    if (!n) throw new Error("unreachable: the fixture is a valid event");
    const delivery = await suDb.chatwootWebhookDelivery.create({
      data: {
        tenantId,
        chatwootInstanceId: world.instanceId,
        deliveryId: `resume-${process.pid}-${night.convId}-${messageId}`,
        event,
        status: "PENDING",
      },
      select: { id: true },
    });
    await processChatwootDelivery({
      tenantId,
      instanceId: world.instanceId,
      deliveryRowId: delivery.id,
      agentBotId: 9,
      normalized: n,
      base: appDb,
      deps: {
        makeModel: fakeModel,
        makeClient: night.cw.make,
        checkpointer: new MemorySaver(),
        contactAuthFetch,
      },
    });
  }
  const jobs = () =>
    suDb.schedulerJob.findMany({
      where: { tenantId, kind: "RESUME_AT_OPENING" },
    });

  test("a message out of hours arms the answer, tells the operator, and is answered at the opening", async () => {
    await setHours(closedNow());
    const night = await silenced([customer(8, "antes")]);
    night.cw.messages.push(customer(40, "olá, tem alguém aí?"));
    await deliver(night, 40);
    expect(night.cw.sent).toEqual([]);
    expect(night.cw.notes.length).toBe(1);
    expect(night.cw.notes[0]).toContain("vai responder quando o horário abrir");
    const [job] = await jobs();
    expect(job?.payload).toMatchObject({
      sinceMessageId: 40,
      agentId: String(world.agentId),
    });
    expect(job?.runAt.getTime()).toBeGreaterThan(Date.now());

    await setHours([]);
    await open(night, await claimed(night, { since: 40 }));
    expect(night.cw.sent).toEqual([REPLY]);
  });

  test("with only the note chosen nothing is armed, and the note says so", async () => {
    await setHours(closedNow());
    await setAgent({
      settings: { availability: { outOfHoursAction: "note_only" } },
    });
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 41);
    expect(await jobs()).toEqual([]);
    expect(night.cw.notes[0]).toContain("não vai responder esta mensagem");
  });

  test("what arrives while the setting is off stays out of the answer, and the note follows the setting", async () => {
    await setHours(closedNow());
    const night = await silenced([customer(8, "antes")]);
    const say = async (id: number, text: string) => {
      night.cw.messages.push(customer(id, text));
      await deliver(night, id);
    };
    await say(50, "tem estacionamento?");
    await say(51, "e bicicletário?");
    expect(night.cw.notes.length).toBe(1);
    await setAgent({
      settings: { availability: { outOfHoursAction: "note_only" } },
    });
    await say(52, "e no feriado?");
    expect(night.cw.notes.length).toBe(2);
    expect(night.cw.notes[1]).toContain("não vai responder esta mensagem");
    await setAgent({});
    await say(53, "vocês têm wifi?");
    expect(night.cw.notes.length).toBe(3);
    expect(night.cw.notes[2]).toContain("vai responder quando o horário abrir");

    const [row] = await jobs();
    expect(row?.payload).toMatchObject({
      sinceMessageId: 50,
      lastSilencedId: 53,
      notOwed: [52],
    });
    await setHours([]);
    const model = new ReadingModel();
    await open(
      night,
      await claimed(night, { payload: row?.payload as object, since: 50 }),
      { makeModel: () => model },
    );
    expect(night.cw.sent).toEqual([REPLY]);
    expect(model.read).toContain("estacionamento");
    expect(model.read).toContain("wifi");
    const claims = await suDb.messageReplyClaim.findMany({
      where: { conversationId: night.id, reason: "CLAIMED" },
      select: { messageId: true },
    });
    expect(claims.map((c) => c.messageId).sort()).toEqual([50, 51, 53]);
  });

  test("a message whose 24 hours end before the opening is not promised an answer", async () => {
    // Closed for the next four days.
    await setHours([
      { date: localDate(0), dateEnd: localDate(3), label: "x", ranges: [] },
    ]);
    const said = async (
      id: number,
      provider: string,
      settings: Record<string, unknown> = {},
      mode = "production",
    ) => {
      seq += 1;
      await setAgent({ settings, mode });
      const night = await silenced([customer(8, "antes")]);
      await suDb.conversation.update({
        where: { id: night.id },
        data: { testActivatedAt: new Date() },
      });
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { channelType: "Channel::Whatsapp", provider },
      });
      try {
        await deliver(night, id, "message_created", "Channel::Whatsapp");
      } finally {
        await suDb.inbox.update({
          where: { id: world.inboxDbId },
          data: { channelType: null, provider: null },
        });
      }
      return night.cw.notes;
    };
    expect(await said(60, "whatsapp_cloud")).toEqual([
      outOfHoursNote("window-closed-at-opening"),
    ]);
    expect(
      await said(61, "whatsapp_cloud", {
        serviceWindow: { templateName: "retomada" },
      }),
    ).toEqual([outOfHoursNote("template-at-opening")]);
    // Under test the opening only drafts the reply.
    expect(await said(63, "whatsapp_cloud", {}, "test")).toEqual([
      outOfHoursNote("draft-at-opening"),
    ]);
    // An unofficial bridge has no window.
    expect(await said(62, "baileys")).toEqual([
      outOfHoursNote("answered-at-opening"),
    ]);
  });

  test("resolving the conversation settles what was waiting; a later message owes only itself", async () => {
    await setHours(closedNow());
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 70);
    await runResolutionHooks({
      tenantId,
      instanceId: world.instanceId,
      conversationId: night.convId,
      inboxId: 7,
      contactInboxId: null,
      base: appDb,
    });
    await deliver(night, 71);
    const [row] = await jobs();
    expect(row?.status).toBe("PENDING");
    expect(row?.payload).toMatchObject({
      sinceMessageId: 71,
      lastSilencedId: 71,
    });
  });

  test("a disabled agent promises nothing: the message opens the conversation for the team", async () => {
    await setHours(closedNow());
    await setAgent({ enabled: false });
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 42);
    expect(await jobs()).toEqual([]);
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes).toEqual([]);
  });

  // The look of the pass over a held conversation, armed by a change of the inbox a minute ago.
  async function look(night: Night) {
    const now = new Date();
    const payload = {
      inboxId: String(world.inboxDbId),
      answerSince: new Date(now.getTime() - 60_000).toISOString(),
      answerUntil: now.toISOString(),
      phase: "look",
    };
    // The conversations of the other tests share the inbox, and would fill the page.
    await suDb.conversation.updateMany({
      where: { tenantId, id: { not: night.id } },
      data: { status: "resolved" },
    });
    const row = await suDb.schedulerJob.create({
      data: {
        tenantId,
        kind: "HELD_CONVERSATIONS",
        dedupeKey: heldConversationsKey(world.inboxDbId),
        status: "CLAIMED",
        runAt: now,
        payload,
      },
    });
    await heldConversationsHandler(
      row as unknown as ClaimedJob,
      appDb,
      {
        makeModel: fakeModel,
        makeClient: night.cw.make,
        checkpointer: new MemorySaver(),
      },
      () => now,
    );
    await suDb.schedulerJob.delete({ where: { id: row.id } });
  }

  for (const action of ["answer_at_opening", "note_only"] as const)
    test(`${action}: an inbox bound a minute ago neither opens the conversation while closed nor answers it once open`, async () => {
      await setHours(closedNow());
      await setAgent({
        settings: { availability: { outOfHoursAction: action } },
      });
      const night = await silenced([customer(8, "antes")]);
      for (const id of [43, 44]) {
        night.cw.messages.push(customer(id, "olá, tem alguém aí?"));
        await deliver(night, id);
      }
      await look(night);
      expect(night.cw.toggled).toEqual([]);

      await setHours([]);
      await look(night);
      expect(night.cw.sent).toEqual([]);
      expect(night.cw.toggled).toEqual([]);

      // What it writes with the schedule open is the pass's again.
      night.cw.messages.push(customer(45, "oi?"));
      await look(night);
      expect(night.cw.sent).toEqual([REPLY]);
    });

  test("a message the schedule leaves with nobody still goes to the team by the pass", async () => {
    await setHours([
      { date: localDate(-1), dateEnd: localDate(900), label: "x", ranges: [] },
    ]);
    const night = await silenced([customer(8, "antes")]);
    night.cw.messages.push(customer(46, "olá, tem alguém aí?"));
    await deliver(night, 46);
    await look(night);
    expect(night.cw.toggled).toEqual(["open"]);
  });

  test("a schedule with no next opening promises nothing", async () => {
    await setHours([
      { date: localDate(-1), dateEnd: localDate(900), label: "x", ranges: [] },
    ]);
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 43);
    expect(await jobs()).toEqual([]);
    expect(night.cw.notes[0]).toContain("não tem próxima abertura");
  });

  test("an agent created from scratch answers at the opening; one that names another action keeps it", async () => {
    const born = async (settings?: Record<string, unknown>) => {
      const made = await createAgent(
        ctx(),
        { name: `Novo ${seq}-${Math.random()}`, systemPrompt: "x", settings },
        appDb,
      );
      const got = await getAgent(ctx(), BigInt(made.id), appDb);
      return (got.settings as { availability?: Record<string, unknown> })
        .availability;
    };
    expect(await born()).toEqual({ outOfHoursAction: "answer_at_opening" });
    expect(await born({ availability: { enabled: false } })).toEqual({
      enabled: false,
      outOfHoursAction: "answer_at_opening",
    });
    expect(
      await born({ availability: { outOfHoursAction: "note_only" } }),
    ).toEqual({ outOfHoursAction: "note_only" });
  });

  const OPENED = outOfHoursNote("opened-for-team");
  const OPENS = {
    settings: { availability: { outOfHoursAction: "open_for_team" } },
  };
  const openForTeam = (over: Parameters<typeof setAgent>[0] = {}) =>
    setAgent({ ...OPENS, ...over });

  describe("the read receipt", () => {
    beforeEach(() => setChannel("Channel::Whatsapp", "baileys"));
    afterEach(() => setChannel(null, null));
    const setChannel = async (
      channelType: string | null,
      provider: string | null,
    ) => {
      await suDb.inbox.update({
        where: { id: world.inboxDbId },
        data: { channelType, provider },
      });
    };
    const marking = (mode: string | undefined, outOfHoursAction: string) =>
      setAgent({
        settings: {
          split: { enabled: true },
          availability: { outOfHoursAction },
          ...(mode ? { readReceipt: { mode } } : {}),
        },
      });

    test.each([
      [undefined, "baileys", ["model", "read 40,41", "typing", "send"]],
      ["on_read", "baileys", ["model", "read 40,41", "typing", "send"]],
      ["on_typing", "baileys", ["model", "read 40,41", "typing", "send"]],
      ["never", "baileys", ["model", "typing", "send"]],
      ["never", "whatsapp_cloud", ["model", "send"]],
    ])(
      "mode %p on %s: nothing is marked while closed, and the answer at the opening marks what it answers",
      async (mode, provider, expected) => {
        await setChannel("Channel::Whatsapp", provider);
        await setHours(closedNow());
        await marking(mode, "answer_at_opening");
        const night = await silenced([customer(8, "antes")]);
        night.cw.messages.push(customer(40, "olá"), customer(41, "oi?"));
        await deliver(night, 40, "message_created", "Channel::Whatsapp");
        await deliver(night, 41, "message_created", "Channel::Whatsapp");
        expect(night.cw.log).toEqual([]);

        await setHours([]);
        const model = new ReadingModel();
        const generate = model._generate.bind(model);
        model._generate = (messages) => {
          night.cw.log.push("model");
          return generate(messages);
        };
        await open(night, await claimed(night, { since: 40 }), {
          makeModel: () => model,
          sleep: async () => {},
        });
        const { log } = night.cw;
        // By default the receipt is started ahead of the model and not awaited, so either comes first.
        const start =
          mode === "on_typing" ? log.slice(0, 2) : log.slice(0, 2).sort();
        expect([...start, ...log.slice(2)]).toEqual(expected);
      },
    );

    test.each([undefined, "on_typing", "never"])(
      "mode %p: handing the conversation to the team marks nothing",
      async (mode) => {
        await setHours(closedNow());
        await marking(mode, "open_for_team");
        const night = await silenced([customer(8, "antes")]);
        await deliver(night, 80, "message_created", "Channel::Whatsapp");
        expect(night.cw.log).toEqual(["open"]);
      },
    );
  });

  test("opening for the team: on arrival, with the note, and nothing is owed at the opening", async () => {
    await setHours(closedNow());
    await openForTeam();
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 80);
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes).toEqual([OPENED]);
    expect(night.cw.sent).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  test("the away message still reaches the customer before the conversation leaves the bot", async () => {
    await setHours(closedNow());
    await openForTeam({
      settings: {
        availability: {
          outOfHoursAction: "open_for_team",
          enabled: true,
          awayMessage: "Estamos fechados.",
        },
      },
    });
    const night = await silenced([customer(8, "antes")]);
    await deliver(night, 81);
    expect(night.cw.sent).toEqual(["Estamos fechados."]);
    expect(night.cw.toggled).toEqual(["open"]);
  });

  test("an agent in test mode and one only watching open nothing", async () => {
    await setHours(closedNow());
    for (const [over, note] of [
      [{ mode: "test" }, outOfHoursNote("test-mode")],
      [{ mode: "monitoring" }, null],
    ] as const) {
      seq += 1;
      await openForTeam(over);
      const night = await silenced([customer(8, "antes")]);
      await suDb.conversation.update({
        where: { id: night.id },
        data: { testActivatedAt: new Date() },
      });
      await deliver(night, 82);
      expect(night.cw.toggled).toEqual([]);
      expect(night.cw.notes).toEqual(note === null ? [] : [note]);
      expect(await jobs()).toEqual([]);
    }
  });

  test("an opening Chatwoot refuses is retried until the team has it, and says nothing before", async () => {
    await setHours(closedNow());
    await openForTeam();
    const night = await silenced([customer(8, "antes")]);
    night.cw.messages.push(customer(83, "olá?"));
    night.cw.failToggles = true;
    await deliver(night, 83);
    expect(night.cw.notes).toEqual([]);
    const [row] = await jobs();
    expect(row?.status).toBe("PENDING");
    expect(row?.dedupeKey).toBe(openForTeamDedupeKey(night.threadId));
    // A follow-up waits for it as for an answer, and an edited schedule leaves it alone.
    expect(await owedResumeAt(tenantId, night.threadId, appDb)).toEqual(
      row?.runAt as Date,
    );
    await setHours([]);
    await retimeResumesOfAgents(tenantId, [world.agentId], appDb);
    expect((await jobs())[0]?.runAt).toEqual(row?.runAt as Date);
    await setHours(closedNow());

    const retry = async (attempts: number) =>
      open(
        night,
        await claimed(night, { payload: row?.payload as object, attempts }),
      );
    await expect(retry(0)).rejects.toThrow("could not be opened");
    expect(night.cw.notes).toEqual([]);
    // Still closed: the retry waits for no opening.
    night.cw.failToggles = false;
    expect(await retry(1)).toEqual({ outcome: "done" });
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes).toEqual([OPENED]);
    // Somebody has it from here on.
    expect(await retry(2)).toEqual({ outcome: "done" });
    expect(night.cw.toggled).toEqual(["open"]);
  });

  test("the retry opens a message with nothing in it for a model to answer", async () => {
    await setHours(closedNow());
    await openForTeam();
    const night = await silenced([customer(10, "")]);
    await open(night, await claimed(night, { payload: { openForTeam: true } }));
    expect(night.cw.toggled).toEqual(["open"]);
    expect(night.cw.notes).toEqual([OPENED]);
  });

  test("the retry opens nothing that somebody already answered", async () => {
    await setHours(closedNow());
    await openForTeam();
    const night = await silenced();
    night.cw.messages.push({
      id: 11,
      content: "Oi, sou a Ana, entregamos sim.",
      message_type: 1,
      private: false,
      sender: { id: 3, type: "user" },
    });
    await open(night, await claimed(night, { payload: { openForTeam: true } }));
    expect(night.cw.toggled).toEqual([]);
    expect(night.cw.notes).toEqual([]);
  });

  test("an opening whose answer was lost still gets its note, unless a person has it", async () => {
    await setHours(closedNow());
    await openForTeam();
    for (const [live, notes] of [
      [{ status: "open", assigneeType: null, assigneeId: null }, [OPENED]],
      [{ status: "open", assigneeType: "User", assigneeId: 3 }, []],
      [{ status: "resolved", assigneeType: null, assigneeId: null }, []],
    ] as const) {
      seq += 1;
      const night = await silenced();
      night.cw.live = live;
      await open(
        night,
        await claimed(night, { payload: { openForTeam: true }, attempts: 1 }),
      );
      expect(night.cw.notes).toEqual([...notes]);
      expect(night.cw.toggled).toEqual([]);
    }
  });

  test("a refused contact is kept from the team only with the hand-off of refused contacts off", async () => {
    await setHours(closedNow());
    for (const [handoffEnabled, answer, toggled, note] of [
      [false, endpoint(200, { authorized: false }), [], "not-served"],
      [false, endpoint(503, {}), ["open"], "opened-for-team"],
      [true, endpoint(200, { authorized: false }), ["open"], "opened-for-team"],
    ] as const) {
      seq += 1;
      const { contactAuth } = authSettings();
      await openForTeam({
        settings: {
          availability: { outOfHoursAction: "open_for_team" },
          contactAuth: { ...contactAuth, handoffEnabled },
        },
      });
      const night = await silenced(undefined, await knownContact());
      await deliver(night, 90, undefined, undefined, answer);
      expect(night.cw.toggled).toEqual([...toggled]);
      expect(night.cw.notes).toEqual([outOfHoursNote(note)]);
      expect(await jobs()).toEqual([]);
    }
  });

  test("an opening whose retry finds the agent changed opens nothing and says the conversation is pending", async () => {
    await setHours(closedNow());
    for (const over of [
      {},
      { settings: { availability: { outOfHoursAction: "note_only" } } },
      { ...OPENS, enabled: false },
      { ...OPENS, mode: "monitoring" },
      { ...OPENS, mode: "test" },
    ]) {
      seq += 1;
      await setAgent(over);
      const night = await silenced();
      const retry = async (attempts: number) =>
        open(
          night,
          await claimed(night, { payload: { openForTeam: true }, attempts }),
        );
      night.cw.failNotes = true;
      await expect(retry(1)).rejects.toThrow("note refused");
      night.cw.failNotes = false;
      expect(await retry(2)).toEqual({ outcome: "done" });
      expect(night.cw.toggled).toEqual([]);
      expect(night.cw.sent).toEqual([]);
      expect(night.cw.notes).toEqual([outOfHoursNote("not-opened")]);
    }
  });

  test("the note goes out once per closed period, whatever the burst, and again in the next one", async () => {
    await setHours(closedNow());
    await setAgent({
      settings: { availability: { outOfHoursAction: "note_only" } },
    });
    const night = await silenced([customer(8, "antes")]);
    // At once, as the deliveries of a burst are.
    await Promise.all([84, 85, 86].map((id) => deliver(night, id)));
    await deliver(night, 87);
    expect(night.cw.notes).toEqual([outOfHoursNote("not-answered")]);
    // The last one was said in a period that already opened.
    await suDb.conversation.update({
      where: { id: night.id },
      data: {
        outOfHoursNoticeSentAt: new Date(Date.now() - 3 * 86_400_000),
      },
    });
    await deliver(night, 88);
    expect(night.cw.notes).toHaveLength(2);
  });
});
