import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { buildAgentGraph } from "@/graph/graph";
import { wasHandedBack } from "@/graph/markers";
import { buildNativeTools } from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";

// update_kanban_task over a card description `<current_card>` shows cut, run through the real graph:
// the refusal hands the whole description back for the model to write again, so it must neither
// spend the turn's tool-call budget nor be released by a call written in the same batch.

const long = `${"Entrega em duas etapas, montagem no local. ".repeat(4)}REF-TAIL-7731`;

function setup() {
  const writes: unknown[] = [];
  const client = {
    updateKanbanTask: async (_taskId: number, fields: unknown) => {
      writes.push(fields);
      return {};
    },
  } as unknown as ChatwootClient;
  const tools = buildNativeTools({
    client,
    conversationId: 7,
    kanban: {
      taskId: 11,
      boardId: 2,
      boardName: "Entregas",
      currentStepId: 7,
      currentStepName: "Agendado",
      steps: [{ id: 7, name: "Agendado" }],
      card: {
        title: "Pedido B18",
        description: long,
        priority: null,
        status: "open",
        value: null,
        startDate: null,
        dueDate: null,
        attributes: {},
        labels: [],
      },
    },
  }).filter((t) => t.name === "update_kanban_task");
  return { writes, tools };
}

// Plays the given rounds of tool calls, one per bound invocation, then answers with text. The raw
// model (no tools bound) is what the hard limit reaches for.
function scripted(rounds: Array<Array<Record<string, unknown>>>) {
  const seen: BaseMessage[][] = [];
  let raw = 0;
  let n = 0;
  const model = {
    async invoke(): Promise<AIMessage> {
      raw++;
      return new AIMessage("anotado");
    },
    bindTools() {
      return {
        async invoke(messages: BaseMessage[]): Promise<AIMessage> {
          seen.push(messages);
          const round = rounds[n++];
          if (!round) return new AIMessage("anotado");
          return new AIMessage({
            content: "",
            tool_calls: round.map((args, i) => ({
              name: "update_kanban_task",
              args,
              id: `c${n}-${i}`,
            })),
          });
        },
      };
    },
  };
  return { model, seen, rawInvokes: () => raw };
}

describe("update_kanban_task hands a cut description back through the graph", () => {
  test("with a budget of one call, the refusal leaves the call for the rewrite", async () => {
    const { writes, tools } = setup();
    const whole = `${long}\nNota: recepção fecha às 16h`;
    const m = scripted([
      [{ description: "Nota: recepção fecha às 16h" }],
      [{ description: whole }],
    ]);
    const hits: unknown[] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: m.model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools,
      maxToolCalls: 1,
      onToolLimit: (info) => hits.push(info),
    });
    const result = await graph.invoke(
      { messages: [new HumanMessage("anota que a recepção fecha às 16h")] },
      { configurable: { thread_id: "handed-back-budget" } },
    );
    expect(writes).toEqual([{ description: whole }]);
    const results = result.messages.filter((x) => x.getType() === "tool");
    expect(results.map(wasHandedBack)).toEqual([true, false]);
    expect(String(results[0]?.content)).toContain(long);
    // The write itself is the one call the budget allows: the round after it runs without tools.
    expect(hits).toEqual([{ maxToolCalls: 1, toolCalls: 1 }]);
    expect(m.rawInvokes()).toBe(1);
  });

  test("two writes in one batch are both refused, and the next round writes", async () => {
    const { writes, tools } = setup();
    const whole = `${long}\nNota B`;
    const m = scripted([
      [{ description: "Nota A" }, { description: "Nota B" }],
      [{ description: whole }],
    ]);
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: m.model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools,
      maxToolCalls: 10,
    });
    const result = await graph.invoke(
      { messages: [new HumanMessage("anota A e B")] },
      { configurable: { thread_id: "handed-back-batch" } },
    );
    expect(writes).toEqual([{ description: whole }]);
    const results = result.messages.filter((x) => x.getType() === "tool");
    expect(results.map(wasHandedBack)).toEqual([true, true, false]);
  });
});
