import { describe, expect, test } from "bun:test";
import type { ToolMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { NATIVE_BASIS } from "@/graph/tools/declared-basis";
import { buildNativeTools } from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { argSchemaOf, argsFit } from "@/modules/decisions/arguments";
import {
  DECISION_ACTION_TOOLS,
  decisionCallArgs,
} from "@/modules/decisions/config";
import { elevenLabsToolDefs } from "@/modules/voice-call/providers/elevenlabs-tools";
import { toVoiceTools } from "@/modules/voice-call/tools";

// The callers of the native tools that are not a chat model writing a fresh call, on an agent that
// asks for the basis: a rule of the decisions engine (the operator's fixed arguments, no model), a
// call the graph replays from a checkpoint written before the agent asked, and the voice engine,
// which declares the tools in its own schema dialect. None of them passes a basis, and each call
// has to run.

type Ctx = Parameters<typeof buildNativeTools>[0];

// `muted`: the client of a turn that does not answer the customer, which is what a watcher has.
function world(muted = false) {
  const writes: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_t, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        if (method === "muted") return muted;
        return async () => {
          if (method === "getConversationLabels") return [];
          if (method === "getKanbanTask") return { board_step_id: 1 };
          if (!method.startsWith("get")) writes.push(method);
          return {};
        };
      },
    },
  ) as unknown as ChatwootClient;
  const ctx = {
    client,
    conversationId: 7,
    kanban: {
      taskId: 3,
      boardName: "Funil",
      currentStepId: 1,
      currentStepName: "Novo",
      card: {},
      steps: [
        { id: 1, name: "Novo", description: null, cancelled: false },
        { id: 2, name: "Fechado", description: null, cancelled: false },
      ],
    },
    kanbanRequireBasis: true,
  } as unknown as Ctx;
  const tools = buildNativeTools(ctx);
  const tool = (name: string) =>
    tools.find((t) => t.name === name) as StructuredToolInterface;
  return { tools, tool, writes };
}

describe("a rule of the decisions engine", () => {
  const RULE_ARGS: Record<string, Record<string, unknown>> = {
    set_labels: { add: ["vip"] },
    handoff_to_human: { reason: "the customer asked for a refund" },
    private_note: { content: "Refund asked." },
    set_custom_attribute: { key: "motivo", value: "reembolso" },
  };
  const WRITE: Record<string, string> = {
    set_labels: "setConversationLabels",
    handoff_to_human: "toggleStatus",
    private_note: "sendPrivateNote",
    set_custom_attribute: "setConversationCustomAttributes",
  };

  test("every tool a rule may run is covered here", () => {
    expect(Object.keys(RULE_ARGS).sort()).toEqual(
      [...DECISION_ACTION_TOOLS].sort(),
    );
    // NOTE: none of them takes a basis. A list added to one of them puts it under the cases below.
    expect(
      DECISION_ACTION_TOOLS.filter((t) => !("exempt" in NATIVE_BASIS[t])),
    ).toEqual([]);
  });

  for (const name of DECISION_ACTION_TOOLS)
    test(`${name}: the rule's arguments fit the schema and the call writes`, async () => {
      const w = world(true);
      const args = decisionCallArgs(name, RULE_ARGS[name] ?? {});
      expect(Object.hasOwn(args, "basis")).toBe(false);
      expect(await argsFit(argSchemaOf(w.tool(name)), args)).toBe(true);
      await w.tool(name).invoke(args);
      expect(w.writes).toContain(WRITE[name] as string);
    });
});

describe("a call saved before the agent asked for the basis", () => {
  // NOTE: the shape the graph's tool node hands a tool when it runs a pending call of the thread.
  test("runs when the tool node replays it, and answers as a tool message", async () => {
    const w = world();
    const out = (await w.tool("kanban_move_card").invoke({
      type: "tool_call",
      id: "call_before",
      name: "kanban_move_card",
      args: { targetStep: "Fechado" },
    })) as ToolMessage;
    expect(w.writes).toEqual(["moveKanbanTask"]);
    expect(out.tool_call_id).toBe("call_before");
    expect(out.status).not.toBe("error");
    expect(String(out.content)).toContain('Moved the card to "Fechado"');
  });
});

describe("the voice engine", () => {
  test("declares the basis as the same closed list, on the tool that has one", () => {
    const w = world();
    const declared = elevenLabsToolDefs(toVoiceTools(w.tools));
    const params = (name: string) =>
      declared.find((t) => t.name === name)?.parameters as {
        properties?: Record<string, { enum?: unknown }>;
      };
    expect(params("kanban_move_card").properties?.basis?.enum).toEqual([
      ...NATIVE_BASIS.kanban_move_card.values,
    ]);
    expect(Object.hasOwn(params("set_labels").properties ?? {}, "basis")).toBe(
      false,
    );
  });

  test("a call with no basis runs, and a refusing one answers without failing the call", async () => {
    const w = world();
    const move = toVoiceTools(w.tools).find(
      (t) => t.name === "kanban_move_card",
    );
    if (!move) throw new Error("kanban_move_card is not offered on a call");
    const asked = await move.invoke(
      { basis: "asking", targetStep: "Fechado" },
      "c1",
    );
    expect(asked).toContain("Not moved:");
    expect(w.writes).toEqual([]);
    const ran = await move.invoke({ targetStep: "Fechado" }, "c2");
    expect(ran).toContain('Moved the card to "Fechado"');
    expect(w.writes).toEqual(["moveKanbanTask"]);
  });
});
