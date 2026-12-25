import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  type ToolMessage,
} from "@langchain/core/messages";
import {
  type StructuredToolInterface,
  type ToolRunnableConfig,
  tool,
} from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import { buildAgentGraph } from "@/graph/graph";
import { markEffectFree } from "@/graph/tools/effect-free";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { fenceReporterOf } from "@/graph/tools/fence-report";
import { markRead, markReadOnly } from "@/graph/tools/reads";

type Call = { name: string; args?: Record<string, unknown> };

// A model that plays a script, one entry per call, and counts every call. Each entry is the step's
// tool calls; an empty entry is a plain text answer. `bareCalls` counts the calls made with no tools
// bound, which is how the hard limit forces an answer.
class ScriptedModel {
  calls = 0;
  bareCalls = 0;
  seen: BaseMessage[][] = [];
  constructor(
    private readonly script: Call[][],
    // A provider that repeats one id across the calls of a step.
    private readonly sharedId = false,
  ) {}
  private next(messages: BaseMessage[]): AIMessage {
    const step = this.script[this.calls] ?? [];
    this.calls++;
    this.seen.push(messages);
    if (step.length === 0) return new AIMessage("texto");
    return new AIMessage({
      content: "",
      tool_calls: step.map((c, i) => ({
        name: c.name,
        args: c.args ?? {},
        id: this.sharedId ? `call_${this.calls}` : `call_${this.calls}_${i}`,
      })),
    });
  }
  async invoke(messages: BaseMessage[]): Promise<AIMessage> {
    this.bareCalls++;
    return this.next(messages);
  }
  bindTools(_tools: unknown) {
    return { invoke: async (m: BaseMessage[]) => this.next(m) };
  }
}

const ran: string[] = [];
const write = (name: string) =>
  tool(
    async () => {
      ran.push(name);
      return "ok";
    },
    { name, description: name, schema: z.object({}) },
  );
const strictWrite = tool(
  async () => {
    ran.push("strict");
    return "ok";
  },
  {
    name: "strict",
    description: "strict",
    schema: z.object({ value: z.string() }),
  },
);
const failingWrite = failableTool(
  async () => {
    ran.push("failing");
    return toolFailure("HTTP 500");
  },
  { name: "failing", description: "failing", schema: z.object({}) },
);
// A refusal the model sees as an ordinary result and the call reports on its config.
const fencedWrite = tool(
  async (_i: unknown, config: ToolRunnableConfig) => {
    ran.push("fenced");
    fenceReporterOf(config)?.({ fence: "allowed_labels", partial: false });
    return "etiqueta fora da lista";
  },
  { name: "fenced", description: "fenced", schema: z.object({}) },
);
const read = (name: string) =>
  markRead(
    tool(
      async () => {
        ran.push(name);
        return `resultado de ${name}`;
      },
      { name, description: name, schema: z.object({}) },
    ),
  );
const effectFree = markEffectFree(
  tool(
    async () => {
      ran.push("search");
      return "trecho";
    },
    { name: "search", description: "search", schema: z.object({}) },
  ),
);
const utility = tool(
  async () => {
    ran.push("get_current_time");
    return "12:00";
  },
  { name: "get_current_time", description: "time", schema: z.object({}) },
);

async function run(
  script: Call[][],
  tools: StructuredToolInterface[],
  opts: {
    observer?: boolean;
    maxToolCalls?: number;
    noEffectCount?: () => number;
    answerSent?: () => boolean;
    sharedId?: boolean;
  } = {},
) {
  ran.length = 0;
  const model = new ScriptedModel(script, opts.sharedId);
  const graph = buildAgentGraph({
    primary: { provider: "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "PROMPT",
    checkpointer: new MemorySaver(),
    tools,
    maxToolCalls: opts.maxToolCalls ?? 10,
    ...(opts.observer === false ? {} : { noReplyChannel: true }),
    ...(opts.noEffectCount ? { noEffectCount: opts.noEffectCount } : {}),
    ...(opts.answerSent ? { answerSent: opts.answerSent } : {}),
  });
  const result = await graph.invoke(
    { messages: [new HumanMessage("conversa")] },
    { configurable: { thread_id: `t-${Math.random()}` } },
  );
  return { model, messages: result.messages as BaseMessage[] };
}

const toolResults = (round: BaseMessage[] | undefined) =>
  (round ?? []).filter((m) => m.getType() === "tool") as ToolMessage[];

describe("an observation ends after a step of writes that leaves nothing to call", () => {
  test("one accepted write: one model call, and the turn ends on an empty message", async () => {
    const { model, messages } = await run([[{ name: "w" }]], [write("w")]);
    expect(model.calls).toBe(1);
    expect(ran).toEqual(["w"]);
    const last = messages.at(-1);
    expect(last?.getType()).toBe("ai");
    expect(last?.content).toBe("");
  });

  test("maxToolCalls 1: no forced call with no tools bound", async () => {
    const { model } = await run([[{ name: "w" }]], [write("w")], {
      maxToolCalls: 1,
    });
    expect(model.calls).toBe(1);
    expect(model.bareCalls).toBe(0);
  });

  test("a repeat the script would make never happens", async () => {
    const { model } = await run(
      [[{ name: "w" }], [{ name: "w" }]],
      [write("w")],
      { maxToolCalls: 2 },
    );
    expect(model.calls).toBe(1);
    expect(ran).toEqual(["w"]);
  });

  test("two different writes in one step both run, and the turn ends", async () => {
    const { model } = await run(
      [[{ name: "a" }, { name: "b" }]],
      [write("a"), write("b")],
    );
    expect(model.calls).toBe(1);
    expect(ran.sort()).toEqual(["a", "b"]);
  });
});

describe("an observation goes on while the model may still have something to do", () => {
  // The bug it catches: the turn ended on the first accepted write, so a model that calls one tool at
  // a time did the first thing its prompt asked for and nothing else.
  test("three writes asked for one at a time all run, once each", async () => {
    const { model } = await run(
      [[{ name: "a" }], [{ name: "b" }], [{ name: "c" }], []],
      [write("a"), write("b"), write("c")],
    );
    expect(ran).toEqual(["a", "b", "c"]);
    expect(model.calls).toBe(4);
    expect(toolResults(model.seen[1])).toHaveLength(1);
  });

  test("a tool that takes one target per call is asked again, a note is not", async () => {
    for (const [name, calls] of [
      ["set_custom_attribute", 3],
      ["set_labels", 3],
      ["suggest_kb_entry", 3],
      ["private_note", 1],
    ] as const) {
      const { model } = await run([[{ name }], [{ name }], []], [write(name)]);
      expect([name, model.calls]).toEqual([name, calls]);
    }
  });

  test("a tool that may write (MCP) left uncalled keeps the next call, a lookup does not", async () => {
    const mcp = await run([[{ name: "w" }], []], [write("w"), read("mcp")]);
    expect(mcp.model.calls).toBe(2);
    const lookups = await run(
      [[{ name: "w" }], []],
      [write("w"), effectFree, utility, markReadOnly(read("get"))],
    );
    expect(lookups.model.calls).toBe(1);
  });

  test("the spent budget ends the turn with a write left uncalled, and no forced call", async () => {
    const { model } = await run(
      [[{ name: "a" }], [{ name: "b" }], []],
      [write("a"), write("b"), write("c")],
      { maxToolCalls: 2 },
    );
    expect(ran).toEqual(["a", "b"]);
    expect(model.calls).toBe(2);
    expect(model.bareCalls).toBe(0);
  });

  test("a model that says it is done (skip_reply) is not asked again", async () => {
    const { model } = await run(
      [[{ name: "a" }, { name: "skip_reply" }], []],
      [write("a"), write("b"), write("skip_reply")],
    );
    expect(model.calls).toBe(1);
  });

  test("skip_reply left uncalled is nothing left to do", async () => {
    const { model } = await run(
      [[{ name: "a" }], []],
      [write("a"), write("skip_reply")],
    );
    expect(model.calls).toBe(1);
  });
});

describe("an observation goes on when the model has something to see", () => {
  for (const [label, t] of [
    ["a marked read (HTTP GET, MCP)", read("r")],
    ["an effect-free tool (search, code)", effectFree],
    ["a utility native", utility],
  ] as const) {
    test(`${label} keeps the next call, which receives the result`, async () => {
      const { model } = await run([[{ name: t.name }], []], [t]);
      expect(model.calls).toBe(2);
      expect(toolResults(model.seen[1])).toHaveLength(1);
    });
  }

  // The bug it catches: results read through a map by id, so a failed write sharing its id with an
  // accepted one read as accepted and the observation ended before the model saw the failure.
  test("a failed write that repeats an accepted one's id keeps the next call", async () => {
    const { model } = await run(
      [[{ name: "failing" }, { name: "w" }], []],
      [failingWrite, write("w")],
      { sharedId: true },
    );
    expect(model.calls).toBe(2);
  });

  test("a read beside a write keeps the next call", async () => {
    const { model } = await run(
      [[{ name: "r" }, { name: "w" }], []],
      [read("r"), write("w")],
    );
    expect(model.calls).toBe(2);
    expect(ran.filter((n) => n === "w")).toHaveLength(1);
  });

  test("arguments the schema refuses keep the next call; the fixed write then ends the turn", async () => {
    const { model } = await run(
      [[{ name: "strict" }], [{ name: "strict", args: { value: "x" } }], []],
      [strictWrite],
    );
    expect(model.calls).toBe(2);
    expect(toolResults(model.seen[1])[0]?.status).toBe("error");
    expect(ran).toEqual(["strict"]);
  });

  test("a failed write keeps the next call", async () => {
    const { model } = await run([[{ name: "failing" }], []], [failingWrite]);
    expect(model.calls).toBe(2);
    expect(toolResults(model.seen[1])[0]?.status).toBe("error");
  });

  test("one accepted write beside a failed one keeps the next call", async () => {
    const { model } = await run(
      [[{ name: "w" }, { name: "failing" }], []],
      [write("w"), failingWrite],
    );
    expect(model.calls).toBe(2);
    expect(toolResults(model.seen[1])).toHaveLength(2);
  });

  test("a fence that refused the call keeps the next call", async () => {
    const { model } = await run([[{ name: "fenced" }], []], [fencedWrite]);
    expect(model.calls).toBe(2);
  });

  test("a call that reported writing nothing keeps the next call", async () => {
    let noEffect = 0;
    const silent = tool(
      async () => {
        noEffect++;
        return "nada a fazer";
      },
      { name: "silent", description: "silent", schema: z.object({}) },
    );
    const { model } = await run([[{ name: "silent" }], []], [silent], {
      noEffectCount: () => noEffect,
    });
    expect(model.calls).toBe(2);
  });

  test("a tool the toolset does not have keeps the next call", async () => {
    const { model } = await run([[{ name: "ghost" }], []], [write("w")]);
    expect(model.calls).toBe(2);
  });
});

describe("a responder is unchanged", () => {
  test("it calls the model again after a write, and that text is the reply", async () => {
    const { model, messages } = await run([[{ name: "w" }], []], [write("w")], {
      observer: false,
    });
    expect(model.calls).toBe(2);
    expect(messages.at(-1)?.content).toBe("texto");
  });

  test("it keeps the forced call with no tools at maxToolCalls", async () => {
    const { model } = await run([[{ name: "w" }], []], [write("w")], {
      observer: false,
      maxToolCalls: 1,
    });
    expect(model.calls).toBe(2);
    expect(model.bareCalls).toBe(1);
  });
});

describe("a turn that owes an answer goes on until it has sent it", () => {
  test("a lookup by POST keeps the next call, which reads the result and answers", async () => {
    const { model } = await run(
      [[{ name: "lookup" }], [{ name: "note" }], []],
      [write("lookup"), write("note")],
      { answerSent: () => ran.includes("note") },
    );
    expect(model.calls).toBe(2);
    expect(toolResults(model.seen[1])).toHaveLength(1);
    expect(ran).toEqual(["lookup", "note"]);
  });

  test("at the tool limit, a turn that still owes its answer is asked for it as text", async () => {
    const { model } = await run([[{ name: "lookup" }], []], [write("lookup")], {
      maxToolCalls: 1,
      answerSent: () => false,
    });
    expect(model.calls).toBe(2);
    const told = (model.seen[1] ?? []).map((m) => String(m.content)).join("\n");
    expect(told).toContain("a resposta à equipe");
    expect(told).not.toContain("Encerre sem escrever nada");
  });

  test("the step that sends the answer ends the turn as before", async () => {
    const { model } = await run(
      [[{ name: "note" }], [{ name: "note" }]],
      [write("note"), write("lookup")],
      { answerSent: () => ran.includes("note") },
    );
    expect(model.calls).toBe(1);
    expect(ran).toEqual(["note"]);
  });
});
