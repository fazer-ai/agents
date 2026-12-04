import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import {
  conversationDividerMessage,
  conversationStamp,
  memoryHeadMessage,
  sentAtStamp,
} from "@/graph/markers";
import type { FlowContext } from "@/modules/flowlog/service";
import type { GuardrailReport } from "@/modules/guardrails/gate";
import {
  GROUNDING_NO_SOURCE_PROMPT,
  GROUNDING_SOURCES_MAX,
} from "@/modules/guardrails/grounding";
import { buildGroundingGate } from "@/modules/guardrails/grounding-gate";
import {
  GROUNDING_DEFAULT_SCOPE,
  type GroundingAction,
  GUARDRAILS_DEFAULTS,
  type GuardrailsConfig,
} from "@/modules/guardrails/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import {
  EMPTY_FAILURES,
  passRawModelFailures,
} from "../utils/raw-model-failures";
import { guardrailModel } from "../utils/scripted-models";

// The factual-grounding check as the turn runs it: when it reviews, what each action leaves for the
// caller, and what the flow line says. A made-up catalog; no real customer text.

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
// A Thursday afternoon in São Paulo (UTC-3).
const CLOCK = {
  now: new Date("2026-11-12T17:05:00Z"),
  timezone: "America/Sao_Paulo",
};
const TEMPLATE = "[resposta substituída]";
const HANDOFF = "[time assume]";
const DRAFT = "Os portões abrem às 16h.";

function cfg(
  action: GroundingAction,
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
    factualGrounding: {
      ...GUARDRAILS_DEFAULTS.factualGrounding,
      enabled: true,
      sourceTools: ["catalogo"],
      action,
    },
    ...over,
  };
}

function flow(): FlowContext {
  return {
    tenantId,
    turnId: `grounding-${process.pid}-${++seq}`,
    source: "inbox",
    base: appDb,
  } as FlowContext;
}

function turn(toolName = "catalogo", result = "Portões: 18h."): BaseMessage[] {
  return [
    new HumanMessage("Que horas abrem os portões?"),
    new AIMessage({
      content: "",
      tool_calls: [{ name: toolName, args: {}, id: "c1" }],
    }),
    new ToolMessage({ content: result, tool_call_id: "c1", name: toolName }),
    new AIMessage(DRAFT),
  ];
}

// Turn 1 asked the catalog; turn 2 answers from memory, calling nothing.
function fromMemory(): BaseMessage[] {
  return [
    new HumanMessage("Que horas abrem os portões?"),
    new AIMessage({
      content: "",
      tool_calls: [{ name: "catalogo", args: {}, id: "m1" }],
    }),
    new ToolMessage({
      content: "Portões: 18h.",
      tool_call_id: "m1",
      name: "catalogo",
    }),
    new AIMessage("Às 18h."),
    new HumanMessage("Tem certeza? Não era às 16h?"),
    new AIMessage(DRAFT),
  ];
}

// A reviewer that reports its usage to the callbacks it is handed, as a provider adapter does.
function billedReviewer(answer: string) {
  return (() => {
    const run = async (_m: unknown, opts?: { callbacks?: unknown[] }) => {
      for (const cb of opts?.callbacks ?? [])
        await (
          cb as { handleLLMEnd?: (o: unknown, id: string) => Promise<void> }
        ).handleLLMEnd?.(
          {
            generations: [
              [
                {
                  text: answer,
                  message: {
                    usage_metadata: {
                      input_tokens: 1200,
                      output_tokens: 80,
                      total_tokens: 1280,
                    },
                  },
                },
              ],
            ],
          },
          "r1",
        );
      return { content: answer };
    };
    return {
      invoke: run,
      withStructuredOutput: () => ({
        invoke: async (m: unknown, opts?: { callbacks?: unknown[] }) => {
          const raw = await run(m, opts);
          return { raw, parsed: JSON.parse(answer) };
        },
      }),
    };
  }) as never;
}

const RUNS = {
  runnable: true,
  provider: "openai",
  model: "revisor",
  baseURL: null,
  apiKey: "k",
} as const;
const NO_KEY = {
  runnable: false,
  reason: "credential_not_found",
  provider: "openai",
  model: "revisor",
} as const;

const VIOLATED = JSON.stringify({
  violated: true,
  claims: [
    { claim: "abre às 16h", type: "contradiction", evidence: "Portões: 18h" },
  ],
  rationale: "horário diferente",
});

const CLEAN = JSON.stringify({ violated: false, claims: [], rationale: "" });

function reviewer(answer: string | Error) {
  const calls: unknown[] = [];
  const make = (() =>
    guardrailModel(async (msgs) => {
      calls.push(msgs);
      if (answer instanceof Error) throw answer;
      return { content: answer };
    })) as never;
  return { calls, make };
}

async function lines(turnId: string) {
  const rows = await flowLogRows(suDb, {
    where: { tenantId, turnId, stage: "guardrail" },
    orderBy: { id: "asc" },
    select: { level: true, status: true, detail: true },
  });
  return rows.map((r) => r.detail as Record<string, unknown>);
}

test("off, or with no source tool named, there is no hook at all", () => {
  const base = cfg("observe");
  expect(
    buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: { ...base, enabled: false },
      reviewer: RUNS,
      flow: { tenantId: 1n, turnId: "x", source: "inbox" } as FlowContext,
    }),
  ).toBeNull();
  expect(
    buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: {
        ...base,
        factualGrounding: { ...base.factualGrounding, sourceTools: [] },
      },
      reviewer: RUNS,
      flow: { tenantId: 1n, turnId: "x", source: "inbox" } as FlowContext,
    }),
  ).toBeNull();
});

describe.skipIf(!dbUp)("a reviewed turn", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "Grounding", slug: `grounding-${process.pid}` },
      })
    ).id;
  });

  afterAll(async () => {
    if (tenantId) {
      await clearFlowLog(suDb, { tenantId });
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  // The bug it catches: a reply stating an in-scope fact with no source consulted went out unchecked,
  // since only a turn a source answered was reviewed.
  test("a turn where no source ran is reviewed, told at system level that nothing was consulted", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    });
    const answered = [
      new HumanMessage("O camarote Aurora dá acesso ao setor Leste?"),
      new AIMessage("Sim, o camarote Aurora dá acesso ao setor Leste."),
    ];
    expect(await gate?.review(answered)).toBeNull();
    const [system, user] = (r.calls[0] ?? []) as BaseMessage[];
    const [line] = await lines(f.turnId);
    expect([
      r.calls.length,
      String(system?.content).includes(GROUNDING_NO_SOURCE_PROMPT),
      String(user?.content).includes("<tool_results>\n\n</tool_results>"),
      line?.verdict,
      line?.sourced,
      line?.sources,
    ]).toEqual([1, true, true, "violated", false, []]);
  });

  test("a turn a source answered is reviewed without the no-source instruction, and says sourced", async () => {
    const r = reviewer(CLEAN);
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    })?.review(turn());
    const [system] = (r.calls[0] ?? []) as BaseMessage[];
    const [line] = await lines(f.turnId);
    expect([
      String(system?.content).includes(GROUNDING_NO_SOURCE_PROMPT),
      line?.verdict,
      line?.sourced,
    ]).toEqual([false, "clean", true]);
  });

  test("the agent's business scope reaches the reviewer's system message, never its user message", async () => {
    const r = reviewer(CLEAN);
    const scope =
      "Explicar como pedir retorno pela conversa é orientação geral.";
    const c = cfg("observe");
    c.factualGrounding = { ...c.factualGrounding, scopeGuidance: scope };
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: c,
      reviewer: RUNS,
      flow: flow(),
      makeModel: r.make,
    })?.review(turn());
    const [system, user] = (r.calls[0] ?? []) as BaseMessage[];
    expect([
      String(system?.content).includes(scope),
      String(system?.content).includes(GROUNDING_DEFAULT_SCOPE),
      String(user?.content).includes(scope),
    ]).toEqual([true, false, false]);
  });

  test("observe records the claims and the evidence, and leaves the reply alone", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    const reports: GuardrailReport[] = [];
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
      logValues: true,
      announce: (rep) => {
        reports.push(rep);
      },
    });
    expect(await gate?.review(turn())).toBeNull();
    expect(gate?.pending()).toBeNull();
    expect(reports[0]?.outcome).toBe("observed");
    expect(reports[0]?.claims?.[0]?.evidence).toBe("Portões: 18h");
    const [line] = await lines(f.turnId);
    expect(line?.check).toBe("factual_grounding");
    expect(line?.action).toBe("observe");
    expect(line?.claims).toEqual([
      { claim: "abre às 16h", type: "contradiction", evidence: "Portões: 18h" },
    ]);
  });

  test("with logToolValues off the line carries the count, not the claims", async () => {
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: reviewer(VIOLATED).make,
    })?.review(turn());
    const [line] = await lines(f.turnId);
    expect(line?.claimCount).toBe(1);
    expect(JSON.stringify(line)).not.toContain("16h");
  });

  // The bug it catches: the review reads the window the history ceiling cut, so a reply quoting a
  // result whose marked call fell outside it had its claims logged whole with logToolValues on.
  test("with logToolValues on, a turn that read a sensitive result outside the window logs the count, not the claims", async () => {
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: reviewer(VIOLATED).make,
      logValues: true,
      sensitiveRead: () => true,
    })?.review(turn());
    const [line] = await lines(f.turnId);
    expect(line?.claimCount).toBe(1);
    expect(JSON.stringify(line)).not.toContain("16h");
  });

  test("revise answers with a note naming the claim", async () => {
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise"),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(VIOLATED).make,
    });
    const note = await gate?.review(turn());
    expect(note?.feedback).toContain("abre às 16h");
    expect(note?.feedback).toContain(DRAFT);
    expect(note?.instruction).not.toContain("abre às 16h");
    expect(gate?.pending()).toBeNull();
  });

  // The bug it catches: a revised verdict carried no place in the turn, so a trace listed it after
  // the rewrite and the calls the rewrite made.
  test("a revised report names the draft's place in the turn", async () => {
    const reports: GuardrailReport[] = [];
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise"),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(VIOLATED).make,
      announce: (rep) => {
        reports.push(rep);
      },
    });
    const t = turn();
    await gate?.review(t);
    const ids = t.flatMap(
      (m) => (m as { tool_calls?: { id?: string }[] }).tool_calls ?? [],
    );
    expect(reports[0]?.outcome).toBe("revised");
    expect(ids.at(-1)?.id).toBeTruthy();
    expect(reports[0]?.afterCallId).toBe(ids.at(-1)?.id);
  });

  test("an empty rewrite leaves the Output template as the decision", async () => {
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise"),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(VIOLATED).make,
    });
    await gate?.review(turn());
    gate?.revised("Abre às 18h.");
    expect(gate?.pending()).toBeNull();
    gate?.revised("  ");
    expect(gate?.pending()).toEqual({ kind: "replaced", reply: TEMPLATE });
  });

  test("template and handoff leave the decision for the output gate", async () => {
    const t = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("template"),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(VIOLATED).make,
    });
    expect(await t?.review(turn())).toBeNull();
    expect(t?.pending()).toEqual({ kind: "replaced", reply: TEMPLATE });
    const h = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("handoff"),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(VIOLATED).make,
    });
    await h?.review(turn());
    expect(h?.pending()).toEqual({ kind: "handed-off", reply: HANDOFF });
  });

  test("a clean verdict changes nothing, and its review is still a line with its size and cost", async () => {
    const f = flow();
    const reports: GuardrailReport[] = [];
    const rows: { node: string | null; promptTokens: number }[] = [];
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise"),
      reviewer: RUNS,
      flow: f,
      makeModel: billedReviewer(
        '{"violated": false, "claims": [], "rationale": ""}',
      ),
      persistUsage: async (row) => {
        rows.push({ node: row.node, promptTokens: row.promptTokens });
      },
      announce: (rep) => {
        reports.push(rep);
      },
    });
    expect(await gate?.review(turn())).toBeNull();
    expect(gate?.pending()).toBeNull();
    expect(reports.map((x) => x.outcome)).toEqual(["clean"]);
    const [line] = await lines(f.turnId);
    expect(line).toMatchObject({
      check: "factual_grounding",
      verdict: "clean",
      claimCount: 0,
      sources: ["catalogo"],
      resultChars: "Portões: 18h.".length,
      earlierSources: 0,
      inputTokens: 1200,
      outputTokens: 80,
    });
    expect(line?.action).toBeUndefined();
    expect(rows).toEqual([{ node: "guardrail_grounding", promptTokens: 1200 }]);
  });

  test("a turn that calls nothing is reviewed against a source an earlier turn in the window returned", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    });
    expect(await gate?.review(fromMemory())).toBeNull();
    expect(r.calls).toHaveLength(1);
    const sent = JSON.stringify(r.calls[0]);
    expect(sent).toContain('turn=\\"earlier\\" turns_back=\\"1\\"');
    expect(sent).toContain("Portões: 18h.");
    const [line] = await lines(f.turnId);
    expect(line).toMatchObject({ verdict: "violated", earlierSources: 1 });
  });

  // A source asked `gap` customer messages before the reply, the conversation between it and the reply
  // padding the thread with exchanges that call nothing.
  function sourceFarBack(gap: number): BaseMessage[] {
    const pad: BaseMessage[] = [];
    for (let i = 0; i < gap; i++)
      pad.push(
        new HumanMessage(`Pergunta ${i}`),
        new AIMessage(`Resposta ${i}`),
      );
    return [...fromMemory().slice(0, 4), ...pad, ...fromMemory().slice(4)];
  }

  async function reviewWith(
    messages: BaseMessage[],
    contextMessages: number,
  ): Promise<{
    system: string;
    sent: string;
    line: Record<string, unknown> | undefined;
  }> {
    const r = reviewer(VIOLATED);
    const base = cfg("observe");
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: {
        ...base,
        factualGrounding: { ...base.factualGrounding, contextMessages },
      },
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    })?.review(messages);
    const [system, user] = (r.calls[0] ?? []) as BaseMessage[];
    const [line] = await lines(f.turnId);
    return {
      system: String(system?.content ?? ""),
      sent: String(user?.content ?? ""),
      line,
    };
  }

  // The bug it catches: a reply repeating what a source returned 15 messages back was flagged as
  // unsupported, since the sources came only from the conversation window shown.
  test("a source asked further back than the conversation shown still travels, up to the source window", async () => {
    const near = await reviewWith(sourceFarBack(28), 4);
    expect([near.line?.sourced, near.line?.earlierSources]).toEqual([true, 1]);
    expect(near.sent).toContain("Portões: 18h.");
    expect(near.sent).not.toContain("Pergunta 0");
    const far = await reviewWith(sourceFarBack(31), 4);
    expect([far.line?.sourced, far.line?.earlierSources]).toEqual([false, 0]);
  });

  // Turn by turn, the calls each one made, the customer asking and the agent answering; the last
  // answer is the reply under review. Call ids restart every turn, as a provider's `call_0` does.
  type Call = [
    name: string,
    args: Record<string, unknown>,
    result: string,
    status?: "error",
  ];
  function askedTurns(turns: Call[][]): BaseMessage[] {
    return turns.flatMap((calls, i) => [
      new HumanMessage(`Pergunta ${i + 1}`),
      ...calls.flatMap(([name, args, result, status], j) => [
        new AIMessage({
          content: "",
          tool_calls: [{ name, args, id: `call_${j}` }],
        }),
        new ToolMessage({
          content: result,
          tool_call_id: `call_${j}`,
          name,
          ...(status ? { status } : {}),
        }),
      ]),
      new AIMessage(i === turns.length - 1 ? DRAFT : `Resposta ${i + 1}`),
    ]);
  }
  const AURORA = { evento: "aurora", filtros: [{ setor: "pista", lote: 1 }] };
  const PAGE = "CATALOGO-A Aurora: portões 18h, pista no lote 1.";
  const CHANGED = "CATALOGO-B Aurora: portões 18h, pista no lote 2.";
  const copies = (sent: string, mark: string) => sent.split(mark).length - 1;

  // The bug it catches: a source asked again on each follow-up reached the reviewer once per turn, as
  // an earlier source of every previous turn and again as this turn's call, so a review's input grew
  // with every question while what it judged against did not.
  test("a source asked again with the same arguments and result travels once, as the latest call", async () => {
    const asked: Call = ["catalogo", AURORA, PAGE];
    const fourth = await reviewWith(
      askedTurns([[asked], [asked], [], [asked]]),
      6,
    );
    expect(copies(fourth.sent, "CATALOGO-A")).toBe(1);
    expect(fourth.sent).not.toContain('turn="earlier"');
    expect([fourth.line?.earlierSources, fourth.line?.resultChars]).toEqual([
      0,
      PAGE.length,
    ]);
    const third = await reviewWith(askedTurns([[asked], [asked], []]), 6);
    expect(copies(third.sent, "CATALOGO-A")).toBe(1);
    expect(third.sent).toContain('turn="earlier" turns_back="1"');
    expect([third.line?.earlierSources, third.line?.resultChars]).toEqual([
      1,
      PAGE.length,
    ]);
    // The same arguments written in another key order, twice in one turn, are still one call.
    const reordered: Call = [
      "catalogo",
      { filtros: [{ lote: 1, setor: "pista" }], evento: "aurora" },
      PAGE,
    ];
    const twice = await reviewWith(askedTurns([[asked, reordered]]), 6);
    expect(copies(twice.sent, "CATALOGO-A")).toBe(1);
    expect(twice.line?.resultChars).toBe(PAGE.length);
  });

  // The bug it catches: a dedupe keyed on the tool and its arguments alone drops the evidence that the
  // catalog changed between turns, or that another event was asked about.
  test("the same arguments with a changed result, other arguments or another tool are evidence and travel", async () => {
    const changed = await reviewWith(
      askedTurns([
        [["catalogo", AURORA, PAGE]],
        [["catalogo", AURORA, CHANGED]],
        [],
        [["catalogo", AURORA, PAGE]],
      ]),
      6,
    );
    expect([
      copies(changed.sent, "CATALOGO-A"),
      copies(changed.sent, "CATALOGO-B"),
    ]).toEqual([1, 1]);
    expect(changed.sent).toContain('turn="earlier" turns_back="2"');
    // In the order the calls were made: the earlier result first.
    expect(changed.sent.indexOf("CATALOGO-B")).toBeLessThan(
      changed.sent.indexOf("CATALOGO-A"),
    );
    expect([changed.line?.earlierSources, changed.line?.resultChars]).toEqual([
      1,
      PAGE.length + CHANGED.length,
    ]);
    const other = await reviewWith(
      askedTurns([
        [["catalogo", AURORA, PAGE]],
        [["catalogo", { ...AURORA, evento: "boreal" }, PAGE]],
        [],
        [["catalogo", AURORA, PAGE]],
      ]),
      6,
    );
    expect(copies(other.sent, "CATALOGO-A")).toBe(2);
    expect(other.line?.earlierSources).toBe(1);
    // Another tool answering the same arguments with the same text is another call.
    const twoTools = await reviewWith(
      askedTurns([
        [
          ["agenda", AURORA, PAGE],
          ["clima", AURORA, PAGE],
        ],
      ]),
      6,
    );
    expect(copies(twoTools.sent, "CATALOGO-A")).toBe(2);
    // A repeat that errored with the same text is no source; the call that answered still is.
    const errored = await reviewWith(
      askedTurns([
        [["catalogo", AURORA, PAGE]],
        [["catalogo", AURORA, PAGE, "error"]],
      ]),
      6,
    );
    expect(copies(errored.sent, "CATALOGO-A")).toBe(2);
    expect([errored.line?.sourced, errored.line?.earlierSources]).toEqual([
      true,
      1,
    ]);
  });

  // The bug it catches: the ceiling counting every copy refused a review whose single result fits.
  test("the ceiling measures what travels: a result asked three times that fits once is reviewed", async () => {
    const big: Call = [
      "catalogo",
      AURORA,
      `CATALOGO-A ${"x".repeat(GROUNDING_SOURCES_MAX / 2)}`,
    ];
    const { line } = await reviewWith(askedTurns([[big], [big], [], [big]]), 6);
    expect(line?.outcome).toBeUndefined();
    expect(line).toMatchObject({
      verdict: "violated",
      resultChars: big[2].length,
    });
  });

  test("with contextMessages at 0 the reviewer reads the turn alone: no conversation, no earlier source, no memory", async () => {
    const { sent, line } = await reviewWith(
      [
        memoryHeadMessage(
          "<atendimentos-anteriores>\nO cliente se chama Rui.\n</atendimentos-anteriores>",
        ),
        ...fromMemory(),
      ],
      0,
    );
    expect([line?.sourced, line?.earlierSources]).toEqual([false, 0]);
    expect(sent).toContain("(no earlier messages)");
    expect(sent).not.toContain("Rui");
  });

  // Turn 1 opens a case; turn 3 asks the same tool to add a note and it refuses, the case being open.
  const OPENED = "Caso #5512 aberto; a equipe responde por e-mail.";
  const REFUSED =
    "Nothing was opened: a case is already open for this contact.";
  function caseThenRefusal(refusedNow = true): BaseMessage[] {
    return [
      new HumanMessage("Quero o reembolso do pedido 4471."),
      new AIMessage({
        content: "",
        tool_calls: [{ name: "abrir_caso", args: {}, id: "a1" }],
      }),
      new ToolMessage({
        content: OPENED,
        tool_call_id: "a1",
        name: "abrir_caso",
      }),
      new AIMessage("Abri o caso #5512; a equipe responde por e-mail."),
      new HumanMessage("Ok."),
      new AIMessage("Mais alguma coisa?"),
      new HumanMessage("Posso mandar a nota fiscal também?"),
      ...(refusedNow
        ? [
            new AIMessage({
              content: "",
              tool_calls: [{ name: "abrir_caso", args: {}, id: "a2" }],
            }),
            new ToolMessage({
              content: REFUSED,
              tool_call_id: "a2",
              name: "abrir_caso",
            }),
          ]
        : []),
      new AIMessage(
        "Seu caso #5512 já está com a equipe; responda ao e-mail dele com a nota fiscal.",
      ),
    ];
  }

  // The bug it catches: the reviewer saw only this turn's refusal and flagged "the case is already with
  // the team" as a contradiction, since the earlier call that opened it never reached it.
  test("an earlier action's result travels beside this turn's refusal, marked as no source", async () => {
    const { sent, line } = await reviewWith(caseThenRefusal(), 24);
    const earlier =
      '<tool_call name="abrir_caso" source="no" turn="earlier" turns_back="2">';
    expect(sent).toContain(`${earlier}\narguments: {}\nresult:\n${OPENED}`);
    expect(sent).toContain(
      `<tool_call name="abrir_caso" source="no">\narguments: {}\nresult:\n${REFUSED}`,
    );
    expect(sent.indexOf(earlier)).toBeLessThan(sent.indexOf(REFUSED));
    expect(line?.resultChars).toBe(OPENED.length + REFUSED.length);
  });

  test("an earlier call that is no source does not make the review sourced", async () => {
    const { system, sent, line } = await reviewWith(caseThenRefusal(false), 24);
    expect(sent).toContain(OPENED);
    expect([line?.sourced, line?.earlierSources]).toEqual([false, 0]);
    expect(system).toContain(GROUNDING_NO_SOURCE_PROMPT);
  });

  // The bug it catches: a customer who came back the next day had their earlier attendance, which the
  // agent reads, cut from the reviewer's window, so a reply repeating it read as invented.
  test("the window crosses the attendance divider, as the agent's thread does", async () => {
    const stamped = (text: string, id: number) =>
      new HumanMessage({
        content: text,
        additional_kwargs: conversationStamp(id),
      });
    const thread: BaseMessage[] = [
      stamped("Meu pedido é o 4471, posso trocar o tamanho?", 1),
      new AIMessage({
        content: "",
        tool_calls: [{ name: "catalogo", args: {}, id: "p1" }],
      }),
      new ToolMessage({
        content: "Trocas: até 7 dias após a entrega.",
        tool_call_id: "p1",
        name: "catalogo",
      }),
      new AIMessage("Pode, até 7 dias após a entrega."),
      conversationDividerMessage(2, "Voltei, sobre aquele pedido"),
      stamped("Ainda dá tempo?", 2),
      new AIMessage("Sim, o pedido 4471 pode ser trocado em até 7 dias."),
    ];
    const { sent, line } = await reviewWith(thread, 24);
    expect(sent).toContain(
      "customer: Meu pedido é o 4471, posso trocar o tamanho?",
    );
    expect(sent).toContain("customer: Voltei, sobre aquele pedido");
    expect(sent).not.toContain("Contexto do sistema");
    expect([line?.sourced, line?.earlierSources]).toEqual([true, 1]);
  });

  test("a person's message carries the date it was sent, in the agent's timezone, as the agent reads it", async () => {
    const thread: BaseMessage[] = [
      new HumanMessage({
        content: "Posso retirar amanhã?",
        additional_kwargs: sentAtStamp(new Date("2026-11-11T01:30:00Z")),
      }),
      new AIMessage("Pode, a retirada abre às 10h."),
      conversationDividerMessage(2, "Vou hoje então"),
      new AIMessage("Hoje a retirada abre às 10h."),
    ];
    const { sent } = await reviewWith(thread, 24);
    expect(sent).toContain(
      "customer: [10/11/2026 22:30] Posso retirar amanhã?",
    );
    expect(sent).toContain("assistant: Pode, a retirada abre às 10h.");
  });

  test("the memory of earlier attendances opens the conversation as a marked line", async () => {
    const head = memoryHeadMessage(
      '<atendimentos-anteriores>\n<atendimento data="2026-11-01">\nO cliente se chama Rui e pediu a troca do pedido 4471.\n</atendimento>\n</atendimentos-anteriores>',
    );
    const { sent } = await reviewWith([head, ...fromMemory()], 24);
    const context = sent.split("<conversation_context>\n")[1] ?? "";
    expect(context.startsWith("memory: &lt;atendimentos-anteriores&gt;")).toBe(
      true,
    );
    expect(context).toContain("O cliente se chama Rui");
    expect(context.indexOf("memory:")).toBeLessThan(
      context.indexOf("customer: Que horas abrem os portões?"),
    );
  });

  test("the reviewer's message opens with the current instant in the agent's timezone", async () => {
    const { sent } = await reviewWith(turn(), 24);
    expect(
      sent.startsWith(
        "<now>Thursday, 2026-11-12 14:05 (America/Sao_Paulo)</now>\n\n<conversation_context>",
      ),
    ).toBe(true);
  });

  test("a review that fails lets the reply through, unless onFailure holds it", async () => {
    const f = flow();
    const pass = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise"),
      reviewer: RUNS,
      flow: f,
      makeModel: reviewer(new Error("down")).make,
    });
    expect(await pass?.review(turn())).toBeNull();
    expect(pass?.pending()).toBeNull();
    expect((await lines(f.turnId))[0]?.outcome).toBe("analysis_failed");
    const held = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("revise", { onFailure: "hold" }),
      reviewer: RUNS,
      flow: flow(),
      makeModel: reviewer(new Error("down")).make,
    });
    await held?.review(turn());
    expect(held?.pending()).toEqual({ kind: "handed-off", reply: HANDOFF });
  });

  test("a review that fails with an empty message is a failure too, never a clean verdict", async () => {
    const raw = passRawModelFailures();
    try {
      for (const thrown of EMPTY_FAILURES) {
        const make = (() =>
          guardrailModel(async () => {
            throw thrown;
          })) as never;
        const f = flow();
        const held = buildGroundingGate({
          langfuseCfg: null,
          clock: CLOCK,
          cfg: cfg("revise", { onFailure: "hold" }),
          reviewer: RUNS,
          flow: f,
          makeModel: make,
        });
        await held?.review(turn());
        expect(held?.pending()).toEqual({ kind: "handed-off", reply: HANDOFF });
        const [line] = await lines(f.turnId);
        expect(line).toMatchObject({ outcome: "analysis_failed", held: true });
      }
    } finally {
      raw.mockRestore();
    }
  });

  test("results past the ceiling are not reviewed, and the line says why", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    })?.review(turn("catalogo", "x".repeat(GROUNDING_SOURCES_MAX + 1)));
    expect(r.calls).toHaveLength(0);
    expect((await lines(f.turnId))[0]?.outcome).toBe("sources_too_large");
  });

  test("results under the ceiling that pass it once escaped are not reviewed either", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
    })?.review(turn("catalogo", "<".repeat(GROUNDING_SOURCES_MAX / 4 + 1)));
    expect(r.calls).toHaveLength(0);
    const [line] = await lines(f.turnId);
    expect(line?.outcome).toBe("sources_too_large");
    expect(line?.resultChars).toBe((GROUNDING_SOURCES_MAX / 4 + 1) * 4);
  });

  test("the size on the line is the escaped size the ceiling compares", async () => {
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: RUNS,
      flow: f,
      makeModel: reviewer(CLEAN).make,
    })?.review(turn("catalogo", "Portões: <18h> & Pista"));
    const [line] = await lines(f.turnId);
    expect(line?.resultChars).toBe("Portões: &lt;18h&gt; &amp; Pista".length);
  });

  test("a reviewer the resolver refused is reported with its reason, never as clean", async () => {
    const f = flow();
    const r = reviewer(VIOLATED);
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: {
        runnable: false,
        reason: "override_without_provider",
        provider: "openai",
        model: "",
      },
      flow: f,
      makeModel: r.make,
    })?.review(turn());
    expect(r.calls).toHaveLength(0);
    expect((await lines(f.turnId))[0]?.outcome).toBe("model_unavailable");
  });

  test("no key is reported as a missing credential, never as clean", async () => {
    const f = flow();
    await buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("observe"),
      reviewer: NO_KEY,
      flow: f,
      makeModel: reviewer(VIOLATED).make,
    })?.review(turn());
    expect((await lines(f.turnId))[0]?.outcome).toBe("credential_not_found");
  });

  test("a turn that ended is not reviewed, and one ending during the review decides nothing", async () => {
    const r = reviewer(VIOLATED);
    const f = flow();
    const done = new AbortController();
    done.abort(new Error("job deadline"));
    const gate = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("handoff"),
      reviewer: RUNS,
      flow: f,
      makeModel: r.make,
      signal: done.signal,
    });
    expect(await gate?.review(turn())).toBeNull();
    expect(r.calls).toHaveLength(0);
    const ending = new AbortController();
    const mid = buildGroundingGate({
      langfuseCfg: null,
      clock: CLOCK,
      cfg: cfg("handoff"),
      reviewer: RUNS,
      flow: f,
      makeModel: (() =>
        guardrailModel(async () => {
          ending.abort(new Error("job deadline"));
          return { content: VIOLATED };
        })) as never,
      signal: ending.signal,
    });
    expect(await mid?.review(turn())).toBeNull();
    expect(mid?.pending()).toBeNull();
    expect(await lines(f.turnId)).toEqual([]);
  });
  // The rewrite that may consult the sources: what the plan hands the graph, and what the
  // second review decides and writes.
  describe("the rewrite with source tools", () => {
    // What the rewrite wrote after calling the source, with that call in the turn.
    function rewritten(reply = "Os portões abrem às 18h."): BaseMessage[] {
      return [
        ...turn().slice(0, -1),
        new AIMessage({
          content: "",
          tool_calls: [{ name: "catalogo", args: {}, id: "r1" }],
        }),
        new ToolMessage({
          content: "Portões: 18h (confirmado).",
          tool_call_id: "r1",
          name: "catalogo",
        }),
        new AIMessage(reply),
      ];
    }
    const INFO = {
      toolCalls: 1,
      tools: ["catalogo"],
      refused: [],
      inputTokens: 900,
      outputTokens: 40,
    };

    test("revise plans a rewrite with the sources and the cap; off, or another action, plans none", () => {
      const on = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: cfg("revise"),
        reviewer: RUNS,
        flow: flow(),
      });
      expect(on?.revisionPlan()).toMatchObject({
        sourceTools: ["catalogo"],
        maxToolCalls: GUARDRAILS_DEFAULTS.factualGrounding.reviseMaxToolCalls,
      });
      const base = cfg("revise");
      const off = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: {
          ...base,
          factualGrounding: {
            ...base.factualGrounding,
            reviseWithTools: false,
          },
        },
        reviewer: RUNS,
        flow: flow(),
      });
      expect(off?.revisionPlan()).toBeNull();
      const template = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: cfg("template"),
        reviewer: RUNS,
        flow: flow(),
      });
      expect(template?.revisionPlan()).toBeNull();
    });

    test("a clean second review lets the rewrite go, on a revision line with its calls, tokens and verdict", async () => {
      const f = flow();
      const rows: { node: string | null }[] = [];
      const gate = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: cfg("revise"),
        reviewer: RUNS,
        flow: f,
        logValues: true,
        makeModel: billedReviewer(CLEAN),
        persistUsage: async (row) => {
          rows.push({ node: row.node });
        },
      });
      await gate
        ?.revisionPlan()
        ?.review(rewritten(), "Os portões abrem às 18h.", INFO);
      expect(gate?.pending()).toBeNull();
      const all = await lines(f.turnId);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        check: "factual_grounding",
        outcome: "revision",
        verdict: "clean",
        claimCount: 0,
        toolCalls: 1,
        tools: ["catalogo"],
        refused: [],
        revisionInputTokens: 900,
        revisionOutputTokens: 40,
        inputTokens: 1200,
        outputTokens: 80,
      });
      expect(all[0]?.categories).toBeUndefined();
      expect(rows).toEqual([{ node: "guardrail_grounding" }]);
    });

    test("a rewrite still flagged sends the Output template, and the line says so", async () => {
      const f = flow();
      const r = reviewer(VIOLATED);
      const gate = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: cfg("revise"),
        reviewer: RUNS,
        flow: f,
        makeModel: r.make,
      });
      await gate?.revisionPlan()?.review(rewritten(DRAFT), DRAFT, INFO);
      gate?.revised(DRAFT);
      expect(gate?.pending()).toEqual({ kind: "replaced", reply: TEMPLATE });
      expect(r.calls).toHaveLength(1);
      // The rewrite's own result is a source of the second review.
      expect(JSON.stringify(r.calls[0])).toContain("confirmado");
      const [line] = await lines(f.turnId);
      expect(line).toMatchObject({
        outcome: "revision",
        verdict: "violated",
        action: "template",
        claimCount: 1,
      });
    });

    test("an empty rewrite is not reviewed, and the line records it", async () => {
      const f = flow();
      const r = reviewer(CLEAN);
      const gate = buildGroundingGate({
        langfuseCfg: null,
        clock: CLOCK,
        cfg: cfg("revise"),
        reviewer: RUNS,
        flow: f,
        makeModel: r.make,
      });
      await gate?.revisionPlan()?.review(rewritten(""), "", INFO);
      expect(r.calls).toHaveLength(0);
      const [line] = await lines(f.turnId);
      expect(line).toMatchObject({ outcome: "revision", verdict: "empty" });
    });
  });
});
