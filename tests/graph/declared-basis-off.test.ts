import { describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { NATIVE_BASIS } from "@/graph/tools/declared-basis";
import { buildNativeTools } from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { KANBAN_DEFAULTS, readKanbanConfig } from "@/modules/kanban/settings";

// The agent that does not ask for the basis (`kanban.requireBasis` off, which is the default): its
// `kanban_move_card` is the tool with no such argument, to the byte in what the model receives and
// call for call in what reaches Chatwoot. The argument's presence alone changes what a model does
// with the tool, so "off" has to be the absence of the argument and not an argument that is ignored.

type Ctx = Parameters<typeof buildNativeTools>[0];

const KANBAN = {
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
};

// What the model receives for `kanban_move_card` with no basis, serialized: name, description and
// JSON schema, for each shape the tool takes. A change to the tool's own text changes these with it.
const WITHOUT_BASIS: Record<
  string,
  { ctx: Record<string, unknown>; declared: string }
> = {
  "a card with its steps": {
    ctx: { kanban: KANBAN },
    declared:
      '{"name":"kanban_move_card","description":"Move this conversation\'s kanban card to another funnel step. Pass the target step\'s name as `targetStep`, picking one from `<available_steps>` below (the card\'s board and current step are shown there too).\\n\\n<kanban_card board=\\"Funil\\">\\n  <current_step>Novo</current_step>\\n  <available_steps>\\n    <step name=\\"Novo\\"/>\\n    <step name=\\"Fechado\\"/>\\n  </available_steps>\\n</kanban_card>","schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"targetStep":{"type":"string","minLength":1,"description":"The step to move the card to, by its `name` in `<available_steps>`."}},"required":["targetStep"],"additionalProperties":false}}',
  },
  "a card whose steps could not be listed": {
    ctx: { kanban: { ...KANBAN, steps: [] } },
    declared:
      '{"name":"kanban_move_card","description":"Move this conversation\'s kanban card to another funnel step. This card\'s steps could not be listed, so there is no step to move it to.\\n\\n<kanban_card board=\\"Funil\\">\\n  <current_step>Novo</current_step>\\n</kanban_card>","schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"targetStep":{"type":"string","minLength":1,"description":"The step to move the card to, by name."}},"required":["targetStep"],"additionalProperties":false}}',
  },
  "a conversation with no card": {
    ctx: { kanban: undefined },
    declared:
      '{"name":"kanban_move_card","description":"Move this conversation\'s kanban card to another funnel step. This conversation has no kanban card, so this tool does nothing, and there is no step you can read. If the customer asks about the status of an order or a card, this tool cannot answer it: use another tool that can, or tell them you cannot see it from here.","schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"targetStep":{"type":"string","minLength":1,"description":"The step to move the card to, by name."}},"required":["targetStep"],"additionalProperties":false}}',
  },
  "a card with the operator's funnel guidance": {
    ctx: {
      kanban: KANBAN,
      toolInstructions: {
        kanban_move_card: "Move to Fechado only on a signed contract.",
      },
    },
    declared:
      '{"name":"kanban_move_card","description":"Move this conversation\'s kanban card to another funnel step. Pass the target step\'s name as `targetStep`, picking one from `<available_steps>` below (the card\'s board and current step are shown there too).\\n\\nOperator guidance: Move to Fechado only on a signed contract.\\n\\n<kanban_card board=\\"Funil\\">\\n  <current_step>Novo</current_step>\\n  <available_steps>\\n    <step name=\\"Novo\\"/>\\n    <step name=\\"Fechado\\"/>\\n  </available_steps>\\n</kanban_card>","schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"targetStep":{"type":"string","minLength":1,"description":"The step to move the card to, by its `name` in `<available_steps>`."}},"required":["targetStep"],"additionalProperties":false}}',
  },
};

// The agent's setting as the tool context carries it, in every form that is not "on".
const NOT_ASKED: Array<[string, Record<string, unknown>]> = [
  ["the setting absent", {}],
  ["the setting off", { kanbanRequireBasis: false }],
  [
    "the default settings",
    { kanbanRequireBasis: KANBAN_DEFAULTS.requireBasis },
  ],
];

function world(over: Record<string, unknown>) {
  const requests: string[] = [];
  const noEffect: string[] = [];
  const refused: unknown[] = [];
  const client = new Proxy(
    {},
    {
      get: (_t, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        if (method === "muted") return false;
        return async () => {
          requests.push(method);
          return method === "getKanbanTask" ? { board_step_id: 1 } : {};
        };
      },
    },
  ) as unknown as ChatwootClient;
  const ctx = {
    client,
    conversationId: 7,
    kanban: structuredClone(KANBAN),
    onNoEffect: (name: string) => noEffect.push(name),
    onBasisRefused: (r: unknown) => refused.push(r),
    ...over,
  } as unknown as Ctx;
  const move = buildNativeTools(ctx).find(
    (t) => t.name === "kanban_move_card",
  ) as StructuredToolInterface;
  return { move, requests, noEffect, refused };
}

const declared = (t: StructuredToolInterface) =>
  JSON.stringify({
    name: t.name,
    description: t.description,
    schema: toJsonSchema(t.schema),
  });

describe("kanban_move_card on an agent that does not ask for the basis", () => {
  for (const [setting, flag] of NOT_ASKED)
    for (const [shape, { ctx, declared: expected }] of Object.entries(
      WITHOUT_BASIS,
    ))
      test(`${setting}, ${shape}: what the model receives is the tool with no basis, to the byte`, () => {
        expect(declared(world({ ...ctx, ...flag }).move)).toBe(expected);
      });

  // NOTE: the control of the cases above: the same contexts with the setting on do declare it, so
  // the equality is not one a tool that never takes the argument would also pass.
  for (const [shape, { ctx, declared: expected }] of Object.entries(
    WITHOUT_BASIS,
  ))
    test(`the setting on, ${shape}: the tool declares the basis`, () => {
      const on = declared(world({ ...ctx, kanbanRequireBasis: true }).move);
      expect(on).not.toBe(expected);
      expect(on).toContain('"basis"');
    });

  for (const [setting, flag] of NOT_ASKED)
    for (const basis of Object.keys(NATIVE_BASIS.kanban_move_card.refuses))
      test(`${setting}: a call that carries \`${basis}\` moves the card and is reported by nobody`, async () => {
        const w = world(flag);
        const out = await w.move.invoke({ basis, targetStep: "Fechado" });
        expect(String(out)).toContain('Moved the card to "Fechado"');
        expect(w.requests).toEqual(["moveKanbanTask"]);
        expect(w.refused).toEqual([]);
        expect(w.noEffect).toEqual([]);
      });

  // NOTE: the step in hand is the one read at turn prep, with the basis or without it: a second
  // move to the same step is written again with no read before it. Only a refusal reads more.
  test("the requests a turn's two moves make are those of the tool with no basis", async () => {
    for (const [, flag] of NOT_ASKED) {
      const w = world(flag);
      await w.move.invoke({ targetStep: "Fechado" });
      await w.move.invoke({ targetStep: "Fechado" });
      expect(w.requests).toEqual(["moveKanbanTask", "moveKanbanTask"]);
    }
    const on = world({ kanbanRequireBasis: true });
    await on.move.invoke({ basis: "happened", targetStep: "Fechado" });
    await on.move.invoke({ basis: "happened", targetStep: "Fechado" });
    expect(on.requests).toEqual(["moveKanbanTask", "moveKanbanTask"]);
    await on.move.invoke({ basis: "asking", targetStep: "Fechado" });
    expect(on.requests).toEqual([
      "moveKanbanTask",
      "moveKanbanTask",
      "getKanbanTask",
    ]);
  });
});

describe("kanban.requireBasis as the settings store it", () => {
  test("off unless the stored value is the boolean true", () => {
    expect(KANBAN_DEFAULTS.requireBasis).toBe(false);
    for (const stored of [
      undefined,
      null,
      {},
      { kanban: null },
      { kanban: {} },
      { kanban: { requireBasis: false } },
      { kanban: { requireBasis: "true" } },
      { kanban: { requireBasis: 1 } },
      { kanban: { requireBasis: null } },
      { kanban: { instructions: "move on a signed quote" } },
    ])
      expect(readKanbanConfig(stored).requireBasis).toBe(false);
    expect(readKanbanConfig({ kanban: { requireBasis: true } })).toEqual({
      instructions: null,
      requireBasis: true,
    });
  });
});
