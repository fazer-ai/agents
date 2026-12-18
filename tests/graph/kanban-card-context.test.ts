import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import { buildModelAndGraph } from "@/graph/prepare";
import { buildKanbanCardSection } from "@/graph/tools/kanban-card";
import {
  buildNativeTools,
  NATIVE_TOOL_NAMES,
  type ToolCtx,
} from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { voiceAgentFrom } from "@/modules/voice-call/tools";
import { makeConfig } from "../utils/agent-config";

// The linked card's position (board, current step, the board's steps with their notes) is read from
// the prompt context, once per turn, and never from the description of a tool that writes the card.

function seen(t: StructuredToolInterface): string {
  return `${t.description}\n${JSON.stringify(z.toJSONSchema(t.schema as z.ZodType))}`;
}

function byName(tools: StructuredToolInterface[], name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

const client = new Proxy(
  {},
  { get: () => async () => ({}) },
) as unknown as ChatwootClient;

function kanbanAt(stepId: number, stepName: string): ToolCtx["kanban"] {
  return {
    taskId: 11,
    boardName: "Entregas",
    currentStepId: stepId,
    currentStepName: stepName,
    steps: [
      {
        id: 21,
        name: "Aguardando assinatura",
        description: null,
        cancelled: false,
      },
      {
        id: 22,
        name: "Collected",
        description: "Pedido coletado pelo entregador, com a assinatura.",
        cancelled: false,
      },
      { id: 23, name: "Cancelado", description: null, cancelled: true },
    ],
    card: {
      title: "Pedido B18",
      description: "y".repeat(300),
      priority: null,
      status: "open",
      value: null,
      startDate: "2026-06-01",
      dueDate: "2026-06-20",
      attributes: {},
      labels: [],
    },
  } as unknown as ToolCtx["kanban"];
}

const waiting = kanbanAt(21, "Aguardando assinatura");

function tools(
  allowed: string[] = [...NATIVE_TOOL_NAMES],
  kanban: ToolCtx["kanban"] = waiting,
) {
  return buildNativeTools({ client, conversationId: 7, kanban }, allowed);
}

describe("the card's position is a prompt section", () => {
  test("with kanban_move_card granted: the board and the current step", () => {
    const section = buildKanbanCardSection(tools());
    expect(section).not.toBeNull();
    expect(section).toContain('<kanban_card board="Entregas">');
    expect(section).toContain(
      "<current_step>Aguardando assinatura</current_step>",
    );
    expect(section).not.toContain("<step name");
    expect(section?.split("<kanban_card").length).toBe(2);
  });

  test("with only update_kanban_task granted it is there too", () => {
    const section = buildKanbanCardSection(tools(["update_kanban_task"]));
    expect(section).toContain(
      "<current_step>Aguardando assinatura</current_step>",
    );
  });

  test("without a kanban tool, or without a card, there is none", () => {
    expect(
      buildKanbanCardSection(tools(["private_note", "set_labels"])),
    ).toBeNull();
    const noCard = buildNativeTools({ client, conversationId: 7 }, [
      ...NATIVE_TOOL_NAMES,
    ]);
    expect(buildKanbanCardSection(noCard)).toBeNull();
  });
});

describe("the card's position stays out of what tracing exports", () => {
  test("neither card tool carries it in its LangChain metadata", () => {
    for (const name of ["kanban_move_card", "update_kanban_task"]) {
      const meta = JSON.stringify(byName(tools(), name).metadata ?? {});
      expect(meta).not.toContain("Entregas");
      expect(meta).not.toContain("Aguardando assinatura");
    }
    expect(buildKanbanCardSection(tools())).toContain("Aguardando assinatura");
  });
});

describe("a card whose current step is unknown", () => {
  test("the section says the step is unknown instead of leaving it out", () => {
    const unknown = {
      ...(waiting as object),
      currentStepId: null,
      currentStepName: null,
    } as unknown as ToolCtx["kanban"];
    const section = buildKanbanCardSection(tools(undefined, unknown));
    expect(section).toContain('<current_step unknown="true"/>');
  });
});

describe("kanban_move_card only writes", () => {
  test("its description has the board's steps, and the current step only in the context", () => {
    const move = byName(tools(), "kanban_move_card");
    expect(seen(move)).not.toContain("<kanban_card board");
    expect(seen(move)).not.toContain("<current_step>");
    expect(move.description).toMatch(/only writes/);
    expect(move.description).toContain("`<kanban_card>`");
    expect(move.description).toContain('<available_steps board="Entregas">');
    expect(move.description).toContain('<step name="Aguardando assinatura"/>');
    expect(move.description).toContain(
      '<step name="Collected">Pedido coletado pelo entregador, com a assinatura.</step>',
    );
    expect(move.description).toContain(
      '<step name="Cancelado" status="cancelled"/>',
    );
  });

  test("it still refuses a step the board does not have", async () => {
    const out = String(
      await byName(tools(), "kanban_move_card").invoke({
        targetStep: "Entregue",
      }),
    );
    expect(out).toContain('Unknown funnel step "Entregue"');
  });

  test("moving the card changes no tool definition", () => {
    const before = tools().map(seen);
    const after = tools(undefined, kanbanAt(22, "Collected")).map(seen);
    expect(after).toEqual(before);
  });
});

describe("update_kanban_task with a card", () => {
  test("replaces the whole field, and says the excerpt may be cut", () => {
    const t = byName(tools(), "update_kanban_task");
    const d = seen(t);
    expect(d).toContain("Replaces the whole card description");
    const arg = (
      z.toJSONSchema(t.schema as z.ZodType).properties as Record<
        string,
        { description?: string }
      >
    ).description?.description;
    expect(arg).toContain('may be cut short (marked truncated="true")');
    expect(t.description).toContain('<description truncated="true">');
  });

  test("the date arguments carry the formats and the order", () => {
    const props = z.toJSONSchema(
      byName(tools(), "update_kanban_task").schema as z.ZodType,
    ).properties as Record<string, { description?: string }>;
    expect(props.dueDate?.description).toContain("2026-06-20T14:00:00-03:00");
    expect(props.dueDate?.description).toMatch(/Not before the start date/);
    expect(props.startDate?.description).toContain("2026-06-18T09:00:00-03:00");
    expect(props.startDate?.description).toMatch(/Not after the due date/);
  });

  test("names kanban_move_card and private_note only when the turn offers them", () => {
    const all = seen(byName(tools(), "update_kanban_task"));
    expect(all).toContain("kanban_move_card");
    expect(all).toContain("private_note");
    const alone = seen(
      byName(tools(["update_kanban_task"]), "update_kanban_task"),
    );
    expect(alone).not.toContain("kanban_move_card");
    expect(alone).not.toContain("private_note");
  });

  test("points at no tool for the amount", () => {
    const d = seen(byName(tools(), "update_kanban_task"));
    expect(d).not.toMatch(/amount/i);
    expect(d).not.toMatch(/dedicated tools/i);
  });
});

class RecordingModel {
  seen: BaseMessage[][] = [];
  async invoke(messages: BaseMessage[]): Promise<AIMessage> {
    this.seen.push(messages);
    return new AIMessage("ok");
  }
  bindTools(_tools: unknown) {
    return { invoke: (messages: BaseMessage[]) => this.invoke(messages) };
  }
}

async function systemPromptOf(toolset: StructuredToolInterface[]) {
  const model = new RecordingModel();
  const graph = await buildModelAndGraph(
    makeConfig({ systemPrompt: "Você é a assistente." }),
    toolset,
    {
      makeModel: () => model as unknown as BaseChatModel,
      checkpointer: new MemorySaver(),
    },
  );
  await graph.invoke(
    { messages: [new HumanMessage("Meu pedido já foi coletado?")] },
    { configurable: { thread_id: "kanban-card-context" } },
  );
  const first = model.seen[0]?.[0];
  return String(first?.content ?? "");
}

describe("the turn's system prompt", () => {
  test("carries the section once, after the agent's own prompt", async () => {
    const prompt = await systemPromptOf(tools());
    expect(prompt.startsWith("Você é a assistente.\n\n")).toBe(true);
    expect(prompt.split("<kanban_card").length).toBe(2);
    expect(prompt).toContain(
      "<current_step>Aguardando assinatura</current_step>",
    );
  });

  test("is the agent's own without a kanban tool", async () => {
    expect(await systemPromptOf(tools(["private_note"]))).toBe(
      "Você é a assistente.",
    );
  });

  test("a call gets the same section", () => {
    const agent = voiceAgentFrom("Você é a Raquel.", tools());
    expect(agent.systemPrompt.startsWith("Você é a Raquel.\n\n")).toBe(true);
    expect(agent.systemPrompt).toContain(
      "<current_step>Aguardando assinatura</current_step>",
    );
  });
});
