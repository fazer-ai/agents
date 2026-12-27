import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { type StructuredToolInterface, tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { PrismaClient } from "@/../generated/prisma/client";
import { buildAgentGraph, replyWrittenThisTurn } from "@/graph/graph";
import {
  markedNoEffect,
  reportedNoEffect,
  turnReviewVetoToolResult,
} from "@/graph/markers";
import { contentToText } from "@/graph/message-text";
import { scopedNoEffect } from "@/graph/tools/call-scope";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { fenceReporterOf } from "@/graph/tools/fence-report";
import { applyToolPreconditions } from "@/graph/tools/precondition";
import type { FlowContext } from "@/modules/flowlog/service";
import type { GuardrailReport } from "@/modules/guardrails/gate";
import {
  GUARDRAILS_DEFAULTS,
  type GuardrailsConfig,
  type GuardrailTurnReviewConfig,
  type TurnReviewRule,
} from "@/modules/guardrails/settings";
import {
  buildTurnReviewGate,
  turnRuleExcusers,
} from "@/modules/guardrails/turn-review";
import type { firstTurnRuleMatch } from "@/modules/guardrails/turn-rules";
import "@/modules/integrations/toolpacks/google-calendar-mcp";
import {
  buildToolpackTools,
  type ToolpackCtx,
} from "@/modules/integrations/toolpacks/types";
import { dbProbeFailed } from "@/tests/db-gate";
import { calendarHarness } from "../utils/calendar-toolpack-harness";
import {
  type FakeEvent,
  type FakeGoogleCalendar,
  type FakeRefusal,
  fakeGoogleCalendar,
} from "../utils/fake-google-calendar-mcp";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// The operator's rules of the turn review: a pattern on the final reply, excused by a tool that ran,
// with no model call. What fires, what the agent is handed, the budget shared with the model
// reviewer, and the silence a rule's redo may not end in. A made-up order desk, no real customer text.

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
let seq = 0;
const CLOCK = {
  now: new Date("2026-11-12T17:05:00Z"),
  timezone: "America/Sao_Paulo",
};
const TEMPLATE = "[resposta substituída]";
const HANDOFF = "[time assume]";
const NOTE =
  "Você disse que vai encaminhar e não chamou transferir. Chame, ou tire a promessa.";
const PROMISE: TurnReviewRule = {
  name: "promessa-sem-transferir",
  pattern: "vou (encaminhar|passar|transferir)",
  unlessTools: ["handoff_to_human"],
  note: NOTE,
};

function cfg(
  turnReview: Partial<GuardrailTurnReviewConfig>,
  over: Partial<GuardrailsConfig> = {},
): GuardrailsConfig {
  return {
    ...GUARDRAILS_DEFAULTS,
    enabled: true,
    output: {
      ...GUARDRAILS_DEFAULTS.output,
      templateMessage: TEMPLATE,
      handoffMessage: HANDOFF,
    },
    turnReview: {
      ...GUARDRAILS_DEFAULTS.turnReview,
      enabled: true,
      action: "revise",
      judge: false,
      rules: [PROMISE],
      ...turnReview,
    },
    ...over,
  };
}

function flow(): FlowContext {
  return {
    tenantId,
    turnId: `turn-rules-${process.pid}-${++seq}`,
    source: "inbox",
    base: appDb,
  } as FlowContext;
}

const asked = () => [new HumanMessage("Meu pedido não chegou.")];
// The turn after a call to `name` came back: ran, refused by the review, or failed.
// `idle`: it ran and reported that it did nothing, in a result that reads as an ordinary one.
function after(
  name: string,
  how: "ran" | "vetoed" | "failed" | "idle",
): BaseMessage[] {
  const call = { name, args: {}, id: "c1" };
  const answer = new ToolMessage({
    content: how === "failed" ? "erro" : "ok",
    tool_call_id: "c1",
    name,
    ...(how === "failed" ? { status: "error" as const } : {}),
  });
  return [
    ...asked(),
    new AIMessage({ content: "", tool_calls: [call] }),
    how === "vetoed"
      ? turnReviewVetoToolResult(call, "não executada")
      : how === "idle"
        ? markedNoEffect(answer)
        : answer,
  ];
}

function gate(
  c: GuardrailsConfig,
  o: {
    make?: never;
    matchRules?: typeof firstTurnRuleMatch;
    reports?: GuardrailReport[];
    signal?: AbortSignal;
    transferred?: () => boolean;
    excusers?: ReadonlySet<string>;
  } = {},
) {
  const f = flow();
  return {
    f,
    g: buildTurnReviewGate({
      cfg: c,
      reviewer: o.make
        ? {
            runnable: true,
            provider: "openai",
            model: "revisor",
            baseURL: null,
            apiKey: "k",
          }
        : null,
      systemPrompt: "PROMPT",
      flow: f,
      announce: (r) => {
        o.reports?.push(r);
      },
      clock: CLOCK,
      makeModel: o.make,
      matchRules: o.matchRules,
      signal: o.signal,
      transferred: o.transferred,
      excusers: o.excusers,
      langfuseCfg: null,
    }),
  };
}

// The turn's guardrail lines. The writes are not awaited, so the rows' order is not the order of
// emission: a test that counts outcomes sorts them.
async function lines(turnId: string) {
  const rows = await flowLogRows(suDb, {
    where: { tenantId, turnId, stage: "guardrail" },
    orderBy: { id: "asc" },
    select: { level: true, detail: true },
  });
  return rows.map((r) => r.detail as Record<string, unknown>);
}

// The rules through the real graph and the real gate: what the customer would get.
type Step = {
  text: string;
  // A name, or a call with its argument and its id (null: none).
  calls?: (
    | string
    | { name: string; n?: number; args?: object; id?: string | null }
  )[];
};
// What a transfer written as a bare name tells the customer: one with nothing to say is silence.
const SAID = "Um atendente vai continuar o seu atendimento.";
class ScriptedModel {
  seen: BaseMessage[][] = [];
  constructor(private steps: Step[]) {}
  private next(messages: BaseMessage[]): AIMessage {
    this.seen.push(messages);
    const step = this.steps[this.seen.length - 1];
    if (!step) return new AIMessage("");
    return new AIMessage({
      content: step.text,
      tool_calls: (step.calls ?? []).map((c, i) =>
        typeof c === "string"
          ? {
              name: c,
              args: c === "handoff_to_human" ? { customerMessage: SAID } : {},
              id: `call_${this.seen.length}_${i}`,
            }
          : {
              name: c.name,
              args: c.args ?? { n: c.n },
              ...(c.id === undefined
                ? { id: `call_${this.seen.length}_${i}` }
                : c.id
                  ? { id: c.id }
                  : {}),
            },
      ),
    });
  }
  async invoke(messages: BaseMessage[]): Promise<AIMessage> {
    return this.next(messages);
  }
  bindTools() {
    return { invoke: async (m: BaseMessage[]) => this.next(m) };
  }
}

// `idle`: how a tool that answers "ok" says it did nothing. `report` is the call's own config
// (fence-report.ts), `callback` the `onNoEffect` the tool sources are handed (`scopedNoEffect`, as
// prepare.ts wraps it, with no listener behind it, which is the reactive turn), and a function
// decides per call from its argument.
type Idle =
  | "report"
  | "precondition"
  | "callback"
  | "declined"
  | ((args: { n?: number }) => boolean);
async function runTurn(
  steps: Step[],
  c: GuardrailsConfig,
  idle: Partial<Record<string, Idle>> = {},
  extra: StructuredToolInterface[] = [],
  // Whether the caller would deliver a reply written beside a call (the runtime's recovery).
  recovers = false,
  // The model reviewer's model, when the turn has one.
  make?: never,
) {
  const ran: string[] = [];
  const callsReviewed: string[] = [];
  const onNoEffect = scopedNoEffect();
  const named = (name: string) =>
    tool(
      async (input: { n?: number }, config) => {
        ran.push(name);
        const how = idle[name];
        if (how === "callback") onNoEffect(name);
        else if (how === "declined")
          fenceReporterOf(config)?.({ declined: true });
        else if (how === "precondition")
          fenceReporterOf(config)?.({ fence: "precondition", partial: false });
        else if (how === "report" || (typeof how === "function" && how(input)))
          fenceReporterOf(config)?.({ noEffect: true });
        return "ok";
      },
      {
        name,
        description: name,
        schema: z.object({ n: z.number().optional() }),
        // A calendar name stands in for the pack's own tool, as the build seam tags it.
        ...(name.startsWith("calendar_")
          ? { metadata: { toolpack: "GOOGLE_CALENDAR_MCP" } }
          : {}),
      },
    );
  const toolset = [
    ...[...new Set(["handoff_to_human", "skip_reply", ...Object.keys(idle)])]
      .map(named)
      .filter((t) => !extra.some((e) => e.name === t.name)),
    ...extra,
  ];
  const model = new ScriptedModel(steps);
  const { f, g } = gate(c, {
    ...(make ? { make } : {}),
    excusers: turnRuleExcusers(toolset),
  });
  const graph = buildAgentGraph({
    primary: { provider: "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "PROMPT",
    checkpointer: new MemorySaver(),
    // A tool given by the test stands in for the stub of the same name. A name `idle` speaks of
    // gets a stub too.
    tools: toolset,
    retrySilence: () => true,
    reviewCall: g
      ? (turn, call, o) => {
          callsReviewed.push(call.name);
          return g.reviewCall(turn, call, o);
        }
      : undefined,
    reviewsCall: g?.reviewsCall,
    reviewTurnReply: g?.reviewReply,
    turnReviewHalted: g?.halted,
    ...(recovers ? { recoversReply: () => true } : {}),
  });
  const out = await graph.invoke(
    { messages: asked() },
    { configurable: { thread_id: `rules-${Math.random()}` } },
  );
  const messages = out.messages as BaseMessage[];
  return {
    model,
    ran,
    callsReviewed,
    statuses: messages
      .filter((m) => m.getType() === "tool")
      .map((m) => (m as ToolMessage).status),
    // Per tool result of the turn, in order: whether it carries the no-effect fact.
    idleResults: messages
      .filter((m) => m.getType() === "tool")
      .map((m) => reportedNoEffect(m)),
    last: contentToText(messages.at(-1)?.content ?? "").trim(),
    thread: messages.map((m) => contentToText(m.content)).join("\n"),
    recovered: replyWrittenThisTurn(messages),
    pending: g?.pending() ?? null,
    outcomes: (await lines(f.turnId as string)).map((l) => l.outcome).sort(),
  };
}

describe("the turn rules over the Google Calendar MCP tools", () => {
  beforeAll(async () => {
    if (!dbUp) return;
    const t = await suDb.tenant.create({
      data: { name: "turn-rules-g", slug: `turn-rules-g-${process.pid}` },
    });
    tenantId = t.id;
  });
  // The last suite of the file: it clears its own tenant and closes the clients both suites share.
  afterAll(async () => {
    if (dbUp) {
      await clearFlowLog(suDb, { tenantId });
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await app?.$disconnect();
    await su?.$disconnect();
  });

  // Every way a calendar write can be called and not act, each leaving the promise owed, through the
  // pack's real handler over a stubbed Google, the real build seam (its withdrawal fence) and the
  // real precondition wrapper. The generic ways (a fence, a thrown handler, a failure with no id, the
  // review's veto) are the ones `handoff_to_human` walks.
  // How Google answers one tool in a case: a refusal the fake returns, or a request that never
  // gets an answer.
  type Answer = FakeRefusal | "throw";
  const CAL_AT = (hm: string) => `2099-06-22T${hm}:00-03:00`;
  // Free all day; this customer's appointment is ev_1, 14:00 to 15:00, recorded to contact 7.
  const calendarTool = async (
    name: string,
    o: {
      answers?: Record<string, Answer>;
      setup?: (fake: FakeGoogleCalendar, ev: FakeEvent) => void;
      owner?: bigint | null;
      config?: Record<string, unknown>;
      ctx?: Partial<ToolpackCtx>;
      wanted?: boolean;
      unmet?: boolean;
    } = {},
  ) => {
    const fake = fakeGoogleCalendar();
    const ev = fake.addEvent({
      id: "ev_1",
      summary: "Consulta",
      start: CAL_AT("14:00"),
      end: CAL_AT("15:00"),
    });
    const answers = o.answers ?? {};
    fake.refuse = (tool) => {
      const a = answers[tool];
      return a === undefined || a === "throw" ? null : a;
    };
    await suDb.appointment.deleteMany({ where: { tenantId } });
    const owner = o.owner === undefined ? 7n : o.owner;
    if (owner !== null)
      await calendarHarness({
        tenantId,
        db: appDb,
        fake,
        contactDbId: owner,
      }).own(ev, "gcal-cred");
    // NOTE: After the record, which reads the times of the event as it was booked.
    o.setup?.(fake, ev);
    const h = calendarHarness({ tenantId, db: appDb, fake });
    const fetchImpl = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const tool = JSON.parse(String(init?.body ?? "{}"))?.params?.name;
      if (answers[tool] === "throw") throw new Error("network down");
      return fake.fetchImpl(url, init);
    }) as unknown as typeof fetch;
    const onNoEffect = scopedNoEffect();
    const built = buildToolpackTools(
      [
        {
          instanceId: 1n,
          catalogType: "GOOGLE_CALENDAR_MCP",
          config: {
            calendarIds: ["primary"],
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
            ...o.config,
          },
          credentialRef: "gcal-cred",
          enabledTools: [name],
        },
      ],
      h.ctx({
        threadId: h.threadId,
        fetchImpl,
        stillWanted: async () => o.wanted ?? true,
        onNoEffect,
        ...o.ctx,
      }),
    );
    if (o.unmet === undefined) return built;
    return applyToolPreconditions(
      built,
      { [name]: [{ kind: "attribute", scope: "contact", key: "cpf" }] },
      async () => ({
        conversationAttributes: {},
        contactAttributes: o.unmet ? {} : { cpf: "123" },
      }),
      undefined,
      undefined,
      async () => o.wanted ?? true,
      onNoEffect,
    );
  };
  const busyAt = (from: string, to: string) => (fake: FakeGoogleCalendar) => {
    fake.addEvent({ summary: "Ocupado", start: CAL_AT(from), end: CAL_AT(to) });
  };
  // Per tool: the call that acts, the promise a reply makes about it, and the tool's own ways of
  // not acting: [way, the text its result carries, the tools, the call].
  type CalendarWay = [
    string,
    string,
    () => Promise<StructuredToolInterface[]>,
    { name: string; args: object },
  ];
  const CALENDAR_CASES: {
    name: string;
    draft: string;
    call: { name: string; args: object };
    ways: (call: { name: string; args: object }) => CalendarWay[];
  }[] = [
    {
      name: "calendar_create_event",
      draft: "Pronto, marquei a sua consulta.",
      call: {
        name: "calendar_create_event",
        args: {
          summary: "Consulta",
          start: CAL_AT("16:00"),
          end: CAL_AT("17:00"),
        },
      },
      ways: (call) => {
        const t = (o?: Parameters<typeof calendarTool>[1]) => () =>
          calendarTool(call.name, o);
        return [
          [
            "no contact in scope",
            "no contact in scope",
            t({ ctx: { contactDbId: undefined } }),
            call,
          ],
          [
            "no credential",
            "not connected",
            t({ ctx: { resolveCredential: async () => null } }),
            call,
          ],
          [
            "no calendar allowed",
            "No calendar is configured",
            t({ config: { calendarIds: [] } }),
            call,
          ],
          [
            "an invitee address that is not one",
            "attendeeEmail must be one email",
            t({ config: { inviteCustomer: "agent" } }),
            { ...call, args: { ...call.args, attendeeEmail: "não é e-mail" } },
          ],
          [
            "the time is taken",
            "not a bookable",
            t({ setup: busyAt("16:00", "17:00") }),
            call,
          ],
          [
            "availability could not be read",
            "availability cannot be verified",
            t({ answers: { list_events: { http: 500 } } }),
            call,
          ],
          [
            "Google refused the event",
            "denied access",
            t({ answers: { create_event: { http: 403 } } }),
            call,
          ],
          [
            "Google could not be reached",
            "may or may not have been booked",
            t({ answers: { create_event: "throw" } }),
            call,
          ],
          [
            "Google answered with no event",
            "may or may not have been booked",
            t({
              answers: {
                create_event: {
                  http: 200,
                  body: {
                    jsonrpc: "2.0",
                    id: 1,
                    result: { structuredContent: {} },
                  },
                },
              },
            }),
            call,
          ],
          [
            "a precondition did not hold",
            "was not run",
            t({ unmet: true }),
            call,
          ],
          [
            "the run was called off",
            "Failed to reach",
            t({ wanted: false }),
            call,
          ],
        ];
      },
    },
    {
      name: "calendar_update_event",
      draft: "Pronto, remarquei a sua consulta.",
      call: {
        name: "calendar_update_event",
        args: { eventId: "ev_1", start: CAL_AT("16:00"), end: CAL_AT("17:00") },
      },
      ways: (call) => {
        const t = (o?: Parameters<typeof calendarTool>[1]) => () =>
          calendarTool(call.name, o);
        return [
          [
            "no contact in scope",
            "no contact in scope",
            t({ ctx: { contactDbId: undefined } }),
            call,
          ],
          [
            "no credential",
            "not connected",
            t({ ctx: { resolveCredential: async () => null } }),
            call,
          ],
          [
            "no calendar allowed",
            "no longer allows",
            t({ config: { calendarIds: [] } }),
            call,
          ],
          [
            "nothing to change",
            "No fields provided",
            t(),
            { ...call, args: { eventId: "ev_1" } },
          ],
          [
            "the event is not this customer's",
            "not associated",
            t({ owner: null }),
            call,
          ],
          [
            "the event is another customer's",
            "not associated",
            t({ owner: 8n }),
            call,
          ],
          [
            "the event was removed in Google",
            "no longer stands",
            t({ setup: (fake) => fake.events.splice(0) }),
            call,
          ],
          [
            "the event could not be read",
            "could not read the appointment",
            t({ answers: { get_event: { isError: "Backend Error" } } }),
            call,
          ],
          [
            "Google could not be reached",
            "Failed to reach",
            t({ answers: { get_event: "throw" } }),
            call,
          ],
          [
            "the event's times did not come back",
            "current times",
            t({
              setup: (_fake, ev) => {
                ev.start = {};
                ev.end = {};
              },
            }),
            { ...call, args: { eventId: "ev_1", start: CAL_AT("16:00") } },
          ],
          [
            "the new time is taken",
            "not a bookable",
            t({ setup: busyAt("16:00", "17:00") }),
            call,
          ],
          [
            "Google refused the change",
            "denied access",
            t({ answers: { update_event: { http: 403 } } }),
            call,
          ],
          [
            "the change could not be sent",
            "Failed to reach",
            t({ answers: { update_event: "throw" } }),
            call,
          ],
          [
            "a precondition did not hold",
            "was not run",
            t({ unmet: true }),
            call,
          ],
          [
            "the run was called off",
            "Failed to reach",
            t({ wanted: false }),
            call,
          ],
        ];
      },
    },
    {
      name: "calendar_cancel_event",
      draft: "Pronto, cancelei a sua consulta.",
      call: { name: "calendar_cancel_event", args: { eventId: "ev_1" } },
      ways: (call) => {
        const t = (o?: Parameters<typeof calendarTool>[1]) => () =>
          calendarTool(call.name, o);
        return [
          [
            "no contact in scope",
            "no contact in scope",
            t({ ctx: { contactDbId: undefined } }),
            call,
          ],
          [
            "no credential",
            "not connected",
            t({ ctx: { resolveCredential: async () => null } }),
            call,
          ],
          [
            "no calendar allowed",
            "no longer allows",
            t({ config: { calendarIds: [] } }),
            call,
          ],
          [
            "the event is not this customer's",
            "not associated",
            t({ owner: null }),
            call,
          ],
          [
            "the event is another customer's",
            "not associated",
            t({ owner: 8n }),
            call,
          ],
          [
            "the event could not be read",
            "could not read the appointment",
            t({ answers: { get_event: { isError: "Backend Error" } } }),
            call,
          ],
          [
            "Google could not be reached",
            "Failed to reach",
            t({ answers: { get_event: "throw" } }),
            call,
          ],
          [
            "Google refused the cancellation",
            "denied access",
            t({ answers: { update_event: { http: 403 } } }),
            call,
          ],
          [
            "the cancellation could not be sent",
            "Failed to reach",
            t({ answers: { update_event: "throw" } }),
            call,
          ],
          [
            "a precondition did not hold",
            "was not run",
            t({ unmet: true }),
            call,
          ],
          [
            "the run was called off",
            "Failed to reach",
            t({ wanted: false }),
            call,
          ],
        ];
      },
    },
  ];
  for (const c of CALENDAR_CASES) {
    test.skipIf(!dbUp)(
      `${c.name} excuses a promise only when it acted, whatever way it did not`,
      async () => {
        const rule: TurnReviewRule = {
          name: "promessa-agenda",
          pattern: "(marquei|remarquei|cancelei)",
          unlessTools: [c.name],
          note: "Você disse que mexeu na agenda e a ferramenta não agiu.",
        };
        const conf = cfg({ rules: [rule] });
        const failing = (
          run: () => Promise<never> | ReturnType<typeof toolFailure>,
        ) =>
          Object.assign(
            failableTool(async () => run(), {
              name: c.name,
              description: c.name,
              schema: z.object({ n: z.number().optional() }),
            }),
            // As the build seam tags the pack's own tool.
            { metadata: { toolpack: "GOOGLE_CALENDAR_MCP" } },
          );
        const ways: [
          string,
          string,
          Parameters<typeof runTurn>[2],
          () => Promise<StructuredToolInterface[]>,
          Step["calls"],
        ][] = [
          ...c
            .ways(c.call)
            .map(
              ([way, said, tools, call]) =>
                [way, said, {}, tools, [call]] as (typeof ways)[number],
            ),
          [
            "a fence refused it whole",
            "ok",
            { [c.name]: "report" },
            async () => [],
            [c.name],
          ],
          [
            "it answered a failure",
            "Could not write",
            {},
            async () => [failing(() => toolFailure("Could not write."))],
            [c.name],
          ],
          [
            "it threw",
            "",
            {},
            async () => [
              failing(async () => {
                throw new Error("gcal 502");
              }),
            ],
            [c.name],
          ],
          [
            "it failed with no call id",
            "Could not write",
            {},
            async () => [failing(() => toolFailure("Could not write."))],
            [{ name: c.name, n: 1, id: null }],
          ],
        ];
        for (const [way, said, idle, extra, calls] of ways) {
          const t = await runTurn(
            [
              { text: "", calls },
              { text: c.draft },
              {
                text: "Não consegui mexer na agenda agora. Pode ser outro horário?",
              },
            ],
            conf,
            idle,
            await extra(),
          );
          expect([
            way,
            t.thread.toLowerCase().includes(said.toLowerCase()),
          ]).toEqual([way, true]);
          expect([way, t.outcomes]).toEqual([way, ["revised"]]);
        }
        // The review's veto: the call never ran.
        expect(
          await gate(conf, { excusers: new Set([c.name]) }).g?.reviewReply(
            after(c.name, "vetoed"),
            c.draft,
          ),
        ).toBeTruthy();
        // The real handler over a Google that takes the write: it acted, and the promise stands.
        const done = await runTurn(
          [{ text: "", calls: [c.call] }, { text: c.draft }],
          conf,
          {},
          await calendarTool(c.name),
        );
        expect([
          done.statuses,
          done.idleResults,
          done.outcomes,
          done.last,
        ]).toEqual([["success"], [false], [], c.draft]);
        // A call of another calendar tool that acted excuses nothing.
        const other = CALENDAR_CASES.find(
          (x) => x.name !== c.name,
        ) as (typeof CALENDAR_CASES)[number];
        const elsewhere = await runTurn(
          [
            { text: "", calls: [other.call] },
            { text: c.draft },
            {
              text: "Não consegui mexer na agenda agora. Pode ser outro horário?",
            },
          ],
          conf,
          {},
          await calendarTool(other.name),
        );
        expect(elsewhere.outcomes).toEqual(["revised"]);
      },
    );
  }

  // A pack's names are not reserved: an operator's HTTP, code or MCP tool can carry
  // `calendar_create_event` and win it at assembly, and its success says nothing about a booking.
  // Only the calendar pack's own tool excuses a rule on that name.
});
