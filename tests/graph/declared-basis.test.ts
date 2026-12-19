import { describe, expect, test } from "bun:test";
import type {
  StructuredToolInterface,
  ToolRunnableConfig,
} from "@langchain/core/tools";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import type { PrismaClient } from "@/../generated/prisma/client";
import { inCallScope } from "@/graph/tools/call-scope";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { NATIVE_BASIS } from "@/graph/tools/declared-basis";
import { type CallReport, withFenceReporter } from "@/graph/tools/fence-report";
import {
  buildNativeTools,
  buildSimulatedNativeTools,
} from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";

// The declared basis of a native write (graph/tools/declared-basis.ts), on an agent that asks for
// it (`kanban.requireBasis`): which native takes the argument, which values run and which refuse,
// and that a call without it runs. The agent that does not ask is in declared-basis-off.test.ts.

type Ctx = Parameters<typeof buildNativeTools>[0];
type Over = Record<string, unknown>;

function fakeContactDb(): PrismaClient {
  const tx = {
    $executeRaw: async () => 0,
    contact: { findUnique: async () => ({ chatwootContactId: 321 }) },
  };
  return {
    $extends: () => ({ $transaction: (fn: (t: unknown) => unknown) => fn(tx) }),
  } as unknown as PrismaClient;
}

// A conversation with a card, a label and a priority, on an agent that asks for the basis, and a
// client that records every request and keeps the card's step: a move is what the next read says.
function world(over: Over = {}) {
  const requests: Array<{ method: string; args: unknown[] }> = [];
  const answers: Record<string, unknown> = {
    getConversationLabels: ["suporte"],
    getKanbanTask: { board_step_id: 1, labels: [] },
    getConversation: { priority: "high", status: "pending" },
    ...((over.answers as Over | undefined) ?? {}),
  };
  const client = new Proxy(
    {},
    {
      get: (_t, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        if (method === "muted") return over.muted === true;
        return async (...args: unknown[]) => {
          requests.push({ method, args });
          if (method === "updateContact")
            await (
              args[2] as { afterWrite?: () => Promise<void> } | undefined
            )?.afterWrite?.();
          const answer = answers[method];
          if (answer instanceof Error) throw answer;
          if (method === "moveKanbanTask")
            answers.getKanbanTask = { board_step_id: args[1], labels: [] };
          return answer ?? {};
        };
      },
    },
  ) as unknown as ChatwootClient;
  const noEffect: string[] = [];
  const refused: Array<{ tool: string; basis: string }> = [];
  const turnState: Record<string, unknown> = {};
  const { answers: _a, muted: _m, ...ctxOver } = over;
  const ctx = {
    client,
    conversationId: 7,
    kanban: {
      taskId: 3,
      boardId: 1,
      boardName: "Funil",
      currentStepId: 1,
      currentStepName: "Novo",
      steps: [
        { id: 1, name: "Novo", description: null, cancelled: false },
        { id: 2, name: "Fechado", description: null, cancelled: false },
      ],
      card: {
        title: "Pedido B18",
        description: null,
        priority: "medium",
        status: "open",
        value: null,
        startDate: null,
        dueDate: "2026-12-20",
        attributes: {},
        labels: [],
      },
    },
    contactFields: { context: ["name", "email"], writable: ["name", "email"] },
    shownLabels: { conversation: ["suporte"] },
    turnState,
    onNoEffect: (name: string) => noEffect.push(name),
    onBasisRefused: (r: { tool: string; basis: string }) => refused.push(r),
    kanbanRequireBasis: true,
    ...ctxOver,
  } as unknown as Ctx;
  // What reached Chatwoot as a change: every request that is not a read.
  const writes = () =>
    requests.filter((r) => !r.method.startsWith("get")).map((r) => r.method);
  const reads = () =>
    requests.filter((r) => r.method.startsWith("get")).map((r) => r.method);
  const tool = (name: string) =>
    buildNativeTools(ctx).find(
      (t) => t.name === name,
    ) as StructuredToolInterface;
  return { ctx, tool, writes, reads, requests, noEffect, refused, turnState };
}
type World = ReturnType<typeof world>;

async function run(
  t: StructuredToolInterface,
  args: Over,
  cfg?: ToolRunnableConfig,
) {
  const { value, didNothing } = await inCallScope(async () =>
    t.invoke(args, cfg),
  );
  return { text: String(value), didNothing };
}

// One call per tool that writes when it runs, the ctx it needs, and how the write is seen.
interface Site {
  args: Over;
  over?: Over;
  wrote: (w: World) => boolean;
  runs: string[];
  refuses: string[];
  // What a refusal tells the model about where things stand.
  state: string;
}
const SITES: Record<string, Site> = {
  kanban_move_card: {
    args: { targetStep: "Fechado" },
    wrote: (w) => w.writes().includes("moveKanbanTask"),
    runs: ["happened", "doing"],
    refuses: ["asking", "pending"],
    state: 'The card is in "Novo".',
  },
};

// The writes that take no list, each with a call that writes. A model that learned the argument
// on `kanban_move_card` sends it to these too.
const WRITES_WITHOUT_A_LIST: Record<
  string,
  Pick<Site, "args" | "over" | "wrote">
> = {
  set_labels: {
    args: { add: ["vip"] },
    wrote: (w) => w.writes().includes("setConversationLabels"),
  },
  handoff_to_human: {
    args: { reason: "pediu atendente", customerMessage: "Vou te passar." },
    wrote: (w) => w.writes().includes("toggleStatus"),
  },
  set_conversation_priority: {
    args: { priority: "urgent" },
    wrote: (w) => w.writes().includes("togglePriority"),
  },
  resolve_conversation: {
    args: {},
    wrote: (w) => w.turnState.resolveRequested === true,
  },
  set_custom_attribute: {
    args: { key: "plano", value: "empresa" },
    wrote: (w) => w.writes().includes("setConversationCustomAttributes"),
  },
  update_contact: {
    args: { email: "carla@example.com" },
    over: { tenantId: 1n, contactDbId: 7n, base: fakeContactDb() },
    wrote: (w) => w.writes().includes("updateContact"),
  },
  update_kanban_task: {
    args: { dueDate: "2026-12-28", startDate: "2026-12-27" },
    wrote: (w) => w.writes().includes("updateKanbanTask"),
  },
};
const SITE_NAMES = Object.keys(SITES);

const declaration = (t: StructuredToolInterface) =>
  toJsonSchema(t.schema) as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };

describe("the basis each write declares", () => {
  test("only the natives with a list ask for it, and every other native says why it does not", () => {
    expect<string[]>(
      NATIVE_TOOL_NAMES.filter((n) => !("exempt" in NATIVE_BASIS[n])).sort(),
    ).toEqual([...SITE_NAMES].sort());
    for (const n of NATIVE_TOOL_NAMES) {
      const entry = NATIVE_BASIS[n];
      if (!("exempt" in entry)) continue;
      expect(`${n}: ${entry.exempt}`).toMatch(
        /: (writes_nothing|no_list|list_unproven)$/,
      );
    }
    const built = buildNativeTools(world().ctx);
    // NOTE: every site is built here, so none is skipped below for not being offered.
    expect(built.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        ...SITE_NAMES,
        ...Object.keys(WRITES_WITHOUT_A_LIST),
      ]),
    );
    for (const t of built) {
      const asks = Object.hasOwn(declaration(t).properties ?? {}, "basis");
      expect(`${t.name}: ${asks}`).toBe(
        `${t.name}: ${SITE_NAMES.includes(t.name)}`,
      );
    }
  });

  for (const [name, site] of Object.entries(WRITES_WITHOUT_A_LIST)) {
    test(`${name} takes no list, and runs a call that carries a refusing word anyway`, async () => {
      const w = world(site.over);
      const out = await run(w.tool(name), { ...site.args, basis: "asking" });
      expect(site.wrote(w)).toBe(true);
      expect(out.didNothing).toBe(false);
      expect(w.refused).toEqual([]);
      expect(w.noEffect).toEqual([]);
    });
  }

  for (const name of SITE_NAMES) {
    const site = SITES[name] as Site;
    test(`${name}: declared first, as a required enum of its own list`, () => {
      const d = declaration(world(site.over).tool(name));
      expect(Object.keys(d.properties ?? {})[0]).toBe("basis");
      expect(d.required).toContain("basis");
      expect(d.properties?.basis?.enum).toEqual([
        ...site.runs,
        ...site.refuses,
      ]);
      expect(d.properties?.basis?.type).toBe("string");
      // NOTE: a default would let a provider fill the argument for the model.
      expect(Object.hasOwn(d.properties?.basis ?? {}, "default")).toBe(false);
    });

    // NOTE: the model picks a value by what it says about the conversation. A description that
    // told which values stop the call would turn the pick into a choice of outcome.
    test(`${name}: nothing the model reads says which values refuse`, () => {
      const on = world(site.over).tool(name);
      const off = world({ ...site.over, kanbanRequireBasis: false }).tool(name);
      expect(on.description).toBe(off.description);
      const said = String(declaration(on).properties?.basis?.description);
      for (const value of [...site.runs, ...site.refuses])
        expect(said).toContain(`\`${value}\``);
      expect(said).not.toMatch(
        /refus|reject|block|ignored|no effect|nothing (changes|happens|was (changed|written|updated|done))|not (be )?(moved|changed|saved|updated|resolved|handed|run|written|executed)|will not|won't|does not (move|set|change|close|transfer)/i,
      );
    });

    for (const basis of site.runs) {
      test(`${name}: \`${basis}\` runs the call`, async () => {
        const w = world(site.over);
        const out = await run(w.tool(name), { ...site.args, basis });
        expect(site.wrote(w)).toBe(true);
        expect(out.didNothing).toBe(false);
        expect(w.refused).toEqual([]);
      });
    }

    for (const basis of site.refuses) {
      test(`${name}: \`${basis}\` refuses, writes nothing and says where things stand`, async () => {
        const w = world(site.over);
        const reports: CallReport[] = [];
        const out = await run(
          w.tool(name),
          { ...site.args, basis },
          withFenceReporter({}, (r) => reports.push(r)),
        );
        expect(w.writes()).toEqual([]);
        expect(site.wrote(w)).toBe(false);
        expect(out.text).toStartWith(refusalSentence(name, basis));
        expect(out.text).toEndWith(site.state);
        // Heard as a call with no effect by all three listeners, with the value it declared.
        expect(out.didNothing).toBe(true);
        expect(w.noEffect).toEqual([name]);
        expect(w.refused).toEqual([{ tool: name, basis }]);
        expect(reports).toEqual([{ noEffect: true }]);
      });
    }

    // NOTE: a rule of the decisions engine passes fixed arguments, and a call saved in a checkpoint
    // may predate the argument: neither carries a basis, and both have to run.
    for (const [label, extra] of [
      ["no basis", {}],
      ["an empty basis", { basis: "" }],
      ["a value off the list", { basis: "because" }],
      ["a refusing word in another case", { basis: "ASKING" }],
      ["a number", { basis: 3 }],
      ["null", { basis: null }],
      ["an object", { basis: { asking: true } }],
    ] as Array<[string, Over]>) {
      test(`${name}: ${label} runs as a call without the argument`, async () => {
        const w = world(site.over);
        const out = await run(w.tool(name), { ...site.args, ...extra });
        expect(site.wrote(w)).toBe(true);
        expect(out.didNothing).toBe(false);
        expect(w.refused).toEqual([]);
      });
    }
  }
});

// The sentence a refusal opens with, read from the list so the table above stays the only place
// that says WHICH values refuse.
function refusalSentence(name: string, basis: string): string {
  const entry = NATIVE_BASIS[name as keyof typeof NATIVE_BASIS] as {
    refuses?: Record<string, string>;
  };
  const sentence = entry.refuses?.[basis];
  if (!sentence) throw new Error(`${name} has no refusal for ${basis}`);
  return sentence;
}

describe("kanban_move_card", () => {
  test("an unknown step is answered as one, whatever the basis", async () => {
    const w = world();
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Entregue",
    });
    expect(out.text).toContain('Unknown funnel step "Entregue"');
    expect(w.refused).toEqual([]);
  });

  test("a question about the step the card is in is answered with that step", async () => {
    const w = world();
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Novo",
    });
    expect(out.text).toBe('The card is already in "Novo".');
    expect(w.refused).toEqual([]);
    expect(w.writes()).toEqual([]);
  });

  // NOTE: the snapshot says the card is in the step asked for, the live read says someone moved it
  // away: without a basis the call puts it back, and a question must not.
  test("a card someone moved away is not moved back on a question, and the refusal names where it is", async () => {
    const w = world({
      kanban: {
        ...world().ctx.kanban,
        currentStepId: 2,
        currentStepName: "Fechado",
      },
    });
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Fechado",
    });
    expect(w.writes()).toEqual([]);
    expect(out.text).toEndWith('The card is in "Novo".');
    expect(w.refused).toEqual([{ tool: "kanban_move_card", basis: "asking" }]);
  });

  test("after the turn's own move, a refusal names the step the card went to", async () => {
    const w = world();
    const t = w.tool("kanban_move_card");
    await run(t, { basis: "happened", targetStep: "Fechado" });
    expect(w.writes()).toEqual(["moveKanbanTask"]);
    const out = await run(t, { basis: "asking", targetStep: "Novo" });
    expect(out.text).toEndWith('The card is in "Fechado".');
    expect(w.writes()).toEqual(["moveKanbanTask"]);
  });

  // The snapshot is from before the model wrote. An operator moved the card to "Fechado" since,
  // and the board has a third step to ask about: a refusal reads the card before naming a step.
  const movedSince = () =>
    world({
      answers: { getKanbanTask: { board_step_id: 2, labels: [] } },
      kanban: {
        ...world().ctx.kanban,
        steps: [
          ...(world().ctx.kanban?.steps ?? []),
          { id: 3, name: "Cancelado", description: null, cancelled: true },
        ],
      },
    });

  test("a refusal names the step the card is in now, not the one read at turn prep", async () => {
    const w = movedSince();
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Cancelado",
    });
    expect(out.text).toBe(
      `${refusalSentence("kanban_move_card", "asking")} The card is in "Fechado".`,
    );
    expect(w.reads()).toEqual(["getKanbanTask"]);
    expect(w.writes()).toEqual([]);
    expect(w.refused).toEqual([{ tool: "kanban_move_card", basis: "asking" }]);
  });

  test("a question about the step the card has reached since is answered with that step", async () => {
    const w = movedSince();
    const out = await run(w.tool("kanban_move_card"), {
      basis: "pending",
      targetStep: "Fechado",
    });
    expect(out.text).toBe('The card is already in "Fechado".');
    expect(w.writes()).toEqual([]);
    expect(w.refused).toEqual([]);
  });

  test("a refusal whose read of the card fails still refuses, and names no step", async () => {
    const w = world({ answers: { getKanbanTask: new Error("Chatwoot 502") } });
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Fechado",
    });
    expect(out.text).toBe(refusalSentence("kanban_move_card", "asking"));
    expect(out.didNothing).toBe(true);
    expect(w.writes()).toEqual([]);
    expect(w.refused).toEqual([{ tool: "kanban_move_card", basis: "asking" }]);
  });

  // NOTE: the call names the step in hand, so the read is what answers it, with the basis or
  // without it: the failure is the integration's and is said as one, not folded into a refusal.
  test("a question about the step in hand whose read fails is a tool failure", async () => {
    const w = world({ answers: { getKanbanTask: new Error("Chatwoot 502") } });
    const out = await run(w.tool("kanban_move_card"), {
      basis: "asking",
      targetStep: "Novo",
    });
    expect(out.text).toContain("it could not be read just now (Chatwoot 502)");
    expect(w.writes()).toEqual([]);
    expect(w.refused).toEqual([]);
  });

  test("a call that runs reads nothing more than it does without the basis", async () => {
    const w = world();
    await run(w.tool("kanban_move_card"), {
      basis: "happened",
      targetStep: "Fechado",
    });
    expect(w.reads()).toEqual([]);
    expect(w.writes()).toEqual(["moveKanbanTask"]);
  });

  // NOTE: two calls of one turn run side by side. The first names the step in hand and waits on
  // its read of the card. The second moves the card meanwhile, and the turn is then called off:
  // the first must still ask before it writes, or it puts the card back.
  test("a call naming the step in hand still asks before it writes after a sibling call moved the card", async () => {
    let stepId = 1;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const moved: number[] = [];
    const client = {
      muted: false,
      getKanbanTask: async () => {
        await held;
        return { board_step_id: stepId };
      },
      moveKanbanTask: async (_task: number, to: number) => {
        stepId = to;
        moved.push(to);
        return {};
      },
    };
    const w = world({ client, stillWanted: async () => false });
    const t = w.tool("kanban_move_card");
    const back = run(t, { basis: "happened", targetStep: "Novo" });
    await run(t, { basis: "happened", targetStep: "Fechado" });
    release();
    const out = await back;
    expect(moved).toEqual([2]);
    expect(out.text).toContain("called off");
  });

  test("a conversation with no card says so, whatever the basis", async () => {
    const w = world({ kanban: undefined });
    const out = await run(w.tool("kanban_move_card"), {
      basis: "pending",
      targetStep: "Fechado",
    });
    expect(out.text).toContain("no linked kanban card");
    expect(w.refused).toEqual([]);
  });
});

describe("the playground's simulated natives", () => {
  // NOTE: the operator watches the agent decide there, and a call production refuses shown as
  // "was called" would be a decision the agent does not make in production.
  test("without the agent's setting, a call that carries a refusing word is shown as made", async () => {
    const move = buildSimulatedNativeTools(
      world({ kanbanRequireBasis: false }).ctx,
    ).find((t) => t.name === "kanban_move_card") as StructuredToolInterface;
    const made = await run(move, { basis: "asking", targetStep: "Fechado" });
    expect(made.didNothing).toBe(false);
    expect(made.text).toContain("was called");
  });

  test("a refusing basis is shown as refused, and any other call as made", async () => {
    const tools = buildSimulatedNativeTools(world().ctx);
    const move = tools.find(
      (t) => t.name === "kanban_move_card",
    ) as StructuredToolInterface;
    const asked = await run(move, { basis: "asking", targetStep: "Fechado" });
    expect(asked.didNothing).toBe(true);
    expect(asked.text).toContain(refusalSentence("kanban_move_card", "asking"));
    expect(asked.text).toStartWith("[simulated]");
    for (const args of [
      { basis: "happened", targetStep: "Fechado" },
      { targetStep: "Fechado" },
    ]) {
      const made = await run(move, args);
      expect(made.didNothing).toBe(false);
      expect(made.text).toContain("was called");
    }
  });
});
