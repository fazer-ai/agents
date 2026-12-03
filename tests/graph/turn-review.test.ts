import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import {
  buildAgentGraph,
  replyWrittenThisTurn,
  type UnwrittenReplacement,
} from "@/graph/graph";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import {
  isCalledOffToolResult,
  isJsonHeld,
  isUnranToolResult,
  reportedNoEffect,
  turnWasCalledOff,
} from "@/graph/markers";
import { contentToText } from "@/graph/message-text";
import { writeUnwrittenReplacements } from "@/graph/refused-turn";
import { buildThreadStateGraph } from "@/graph/thread-state";
import { scopedNoEffect } from "@/graph/tools/call-scope";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { markRead, markReadOnly } from "@/graph/tools/reads";
import { markSensitiveTool, SENSITIVE_KWARG } from "@/graph/tools/sensitive";
import { customerTurn } from "@/modules/guardrails/turn-review";

// The turn review in the graph: a write call it flags never runs and the model reads why, a read is
// never reviewed, and a reply it flags is redone with the whole toolset and reviewed again. A made-up
// order desk; no real customer text.

type Step = {
  text: string;
  // The provider fails on this call.
  throws?: boolean;
  // `noId`: a provider may send a call with no id.
  calls?: Array<{
    name: string;
    args?: Record<string, unknown>;
    noId?: boolean;
  }>;
};

// Answers by script and records, per call, the messages it saw and the tool names bound to it.
class BoundRecordingModel {
  seen: BaseMessage[][] = [];
  bound: string[][] = [];
  constructor(private steps: Step[]) {}
  private next(messages: BaseMessage[], names: string[]): AIMessage {
    this.seen.push(messages);
    this.bound.push(names);
    const step = this.steps[this.seen.length - 1];
    if (!step) return new AIMessage("");
    if (step.throws) throw new Error("provedor fora do ar");
    return new AIMessage({
      content: step.text,
      tool_calls: (step.calls ?? []).map((c, i) => ({
        name: c.name,
        args: c.args ?? {},
        ...(c.noId ? {} : { id: `call_${this.seen.length}_${i}` }),
      })),
      usage_metadata: {
        input_tokens: 100,
        output_tokens: 10,
        total_tokens: 110,
      },
    });
  }
  async invoke(messages: BaseMessage[]): Promise<AIMessage> {
    return this.next(messages, []);
  }
  bindTools(tools: Array<{ name: string }>) {
    const names = tools.map((t) => t.name);
    return { invoke: async (m: BaseMessage[]) => this.next(m, names) };
  }
}

const ran: string[] = [];
const buscarPedido = markReadOnly(
  markRead(
    tool(
      async () => {
        ran.push("buscar_pedido");
        return '{"pedido":"123","status":"em trânsito"}';
      },
      { name: "buscar_pedido", description: "pedido", schema: z.object({}) },
    ),
  ),
);
// A read whose result the model needs, with nothing saying it has no effect: an integration or MCP
// tool is marked this way, and it is reviewed.
const consultarAgenda = markRead(
  tool(
    async () => {
      ran.push("consultar_agenda");
      return '{"livre":"amanhã 10h"}';
    },
    { name: "consultar_agenda", description: "agenda", schema: z.object({}) },
  ),
);
const transferir = tool(
  async () => {
    ran.push("transferir");
    return "transferido";
  },
  { name: "transferir", description: "transfere", schema: z.object({}) },
);

// The silence tool by name: the graph's silence readers key on it.
const pularResposta = tool(
  async () => {
    ran.push("skip_reply");
    return "ok";
  },
  { name: "skip_reply", description: "silêncio", schema: z.object({}) },
);

const CALL_NOTE = "[Sistema] Revisão do turno: NOTA-DA-CHAMADA";
const REPLY_NOTE = "[Sistema] Revisão do turno: NOTA-DA-RESPOSTA";
const REVIEWER_FEEDBACK =
  "<parecer_do_revisor>\nMOTIVO-LIVRE-DO-REVISOR\n</parecer_do_revisor>";

async function run(
  model: BoundRecordingModel,
  hooks: {
    call?: (name: string) => string | null;
    reply?: (reply: string) => string | null;
  },
  opts: {
    history?: BaseMessage[];
    recoversReply?: () => boolean;
    halted?: () => boolean;
    stillWanted?: () => Promise<boolean>;
    grounding?: (reply: string) => string | null;
    groundingReReview?: () => void;
    groundingSources?: string[];
    groundingMaxCalls?: number;
    retrySilence?: () => boolean;
    standingNotices?: string[];
    spokenNotice?: () => string | null;
    maxHistoryTokens?: number;
  } = {},
) {
  ran.length = 0;
  const calls: string[] = [];
  const replies: string[] = [];
  const canRedo: boolean[] = [];
  const alongside: string[][] = [];
  const instructions: string[] = [];
  const tools: Record<string, string>[] = [];
  const readTools: Record<string, string>[] = [];
  const indexes: (number | undefined)[] = [];
  const replyInstructions: string[] = [];
  const replyTurns: BaseMessage[][] = [];
  const callables: (readonly string[] | undefined)[] = [];
  let heldBack = 0;
  const graph = buildAgentGraph({
    primary: { provider: "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "PROMPT",
    checkpointer: new MemorySaver(),
    tools: [buscarPedido, consultarAgenda, transferir, pularResposta],
    recoversReply: opts.recoversReply,
    turnReviewHalted: opts.halted,
    stillWanted: opts.stillWanted,
    retrySilence: opts.retrySilence,
    onJsonHeldBack: () => {
      heldBack++;
    },
    standingNotices: opts.standingNotices,
    spokenNotice: opts.spokenNotice,
    maxHistoryTokens: opts.maxHistoryTokens,
    revisionPlan: opts.groundingReReview
      ? () => ({
          sourceTools: opts.groundingSources ?? [],
          maxToolCalls: opts.groundingMaxCalls ?? 0,
          review: async () => opts.groundingReReview?.(),
        })
      : undefined,
    reviewReply: opts.grounding
      ? async (_turn, reply) => {
          const note = opts.grounding?.(reply);
          return note ? { instruction: note, feedback: "" } : null;
        }
      : undefined,
    reviewCall: async (_turn, call, o) => {
      calls.push(call.name);
      alongside.push((o?.alongside ?? []).map((c) => c.name));
      instructions.push(o?.instructions ?? "");
      tools.push({ ...(o?.tools ?? {}) });
      readTools.push({ ...(o?.readTools ?? {}) });
      indexes.push(o?.index);
      return hooks.call?.(call.name) ?? null;
    },
    reviewTurnReply: async (turn, reply, o) => {
      replyTurns.push(turn);
      replies.push(reply);
      canRedo.push(o?.canRedo ?? true);
      callables.push(o?.callable);
      replyInstructions.push(o?.instructions ?? "");
      const note = hooks.reply?.(reply) ?? null;
      return note ? { instruction: note, feedback: REVIEWER_FEEDBACK } : null;
    },
  });
  const out = await graph.invoke(
    {
      messages: opts.history ?? [
        new HumanMessage("Cadê meu pedido? Quero falar com alguém."),
      ],
    },
    { configurable: { thread_id: `tr-${Math.random()}` } },
  );
  return {
    messages: out.messages as BaseMessage[],
    calls,
    replies,
    canRedo,
    alongside,
    instructions,
    tools,
    readTools,
    replyInstructions,
    indexes,
    replyTurns,
    callables,
    heldBack: () => heldBack,
  };
}

const text = (m: BaseMessage | undefined) =>
  contentToText(m?.content ?? "").trim();

describe("the turn review in the graph", () => {
  test("a flagged write call does not run, the model reads the note, and the turn goes on", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "transferir" }] },
      { text: "Qual é o número do seu pedido?" },
    ]);
    const { messages, calls, replies } = await run(model, {
      call: (name) => (name === "transferir" ? CALL_NOTE : null),
    });
    expect(ran).toEqual([]);
    expect(calls).toEqual(["transferir"]);
    const answer = messages.find((m) => m.getType() === "tool") as ToolMessage;
    expect(text(answer)).toBe(CALL_NOTE);
    expect(answer.status).toBe("error");
    // Marked as a call that never ran, so the side-effect accounting does not count it.
    expect(isUnranToolResult(answer)).toBe(true);
    expect(
      model.seen[1]?.some(
        (m) => text(m) === CALL_NOTE && m.getType() === "tool",
      ),
    ).toBe(true);
    expect(text(messages.at(-1))).toBe("Qual é o número do seu pedido?");
    expect(replies).toEqual(["Qual é o número do seu pedido?"]);
  });

  test("a read is never reviewed, and a clean write runs", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }, { name: "transferir" }] },
      { text: "Pronto, transferi." },
    ]);
    const { calls } = await run(model, {});
    expect(calls).toEqual(["transferir"]);
    expect(ran.sort()).toEqual(["buscar_pedido", "transferir"]);
  });

  test("beside a flagged write, the read of the same step still runs", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }, { name: "transferir" }] },
      { text: "Seu pedido está em trânsito." },
    ]);
    const { messages } = await run(model, { call: () => CALL_NOTE });
    expect(ran).toEqual(["buscar_pedido"]);
    expect(
      messages.filter((m) => m.getType() === "tool").map((m) => text(m)),
    ).toContain(CALL_NOTE);
  });

  test("a flagged reply is redone with the whole toolset, its call is reviewed, and the draft never reaches the thread", async () => {
    const model = new BoundRecordingModel([
      { text: "Vou te passar para a equipe." },
      { text: "", calls: [{ name: "transferir" }] },
      { text: "Pronto, a equipe já vai te atender." },
    ]);
    const { messages, calls, replies } = await run(model, {
      reply: (r) => (r === "Vou te passar para a equipe." ? REPLY_NOTE : null),
    });
    expect(model.bound[1]).toEqual([
      "buscar_pedido",
      "consultar_agenda",
      "transferir",
      "skip_reply",
    ]);
    expect(
      model.seen[1]?.some(
        (m) => m.getType() === "system" && text(m).includes(REPLY_NOTE),
      ),
    ).toBe(true);
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual(["transferir"]);
    expect(replies).toEqual([
      "Vou te passar para a equipe.",
      "Pronto, a equipe já vai te atender.",
    ]);
    expect(
      messages.some((m) => text(m) === "Vou te passar para a equipe."),
    ).toBe(false);
    expect(text(messages.at(-1))).toBe("Pronto, a equipe já vai te atender.");
  });

  test("the reviewer's reason reaches the redo as data after the history, never in a system message", async () => {
    const model = new BoundRecordingModel([
      { text: "Vou te passar para a equipe." },
      { text: "Qual é o número do seu pedido?" },
    ]);
    await run(model, {
      reply: (r) => (r === "Vou te passar para a equipe." ? REPLY_NOTE : null),
    });
    const redo = model.seen[1] ?? [];
    expect(
      redo.some(
        (m) => m.getType() === "system" && text(m).includes("MOTIVO-LIVRE"),
      ),
    ).toBe(false);
    expect(
      redo.some(
        (m) => m.getType() === "human" && text(m) === REVIEWER_FEEDBACK,
      ),
    ).toBe(true);
  });

  test("a redone reply is reviewed again, and the loop ends when the review lets it go", async () => {
    const model = new BoundRecordingModel([
      { text: "rascunho 1" },
      { text: "rascunho 2" },
      { text: "rascunho 3" },
    ]);
    let notes = 2;
    const { messages, replies } = await run(model, {
      reply: () => (notes-- > 0 ? REPLY_NOTE : null),
    });
    expect(replies).toEqual(["rascunho 1", "rascunho 2", "rascunho 3"]);
    expect(text(messages.at(-1))).toBe("rascunho 3");
    expect(model.seen).toHaveLength(3);
  });

  test("a read-only tool is not reviewed, and a read that may have effects is", async () => {
    const model = new BoundRecordingModel([
      {
        text: "",
        calls: [{ name: "buscar_pedido" }, { name: "consultar_agenda" }],
      },
      { text: "Seu pedido está em trânsito." },
    ]);
    const { calls } = await run(model, {});
    expect(calls).toEqual(["consultar_agenda"]);
  });

  test("a turn called off while the review ran refuses the call instead of running it", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "transferir" }] },
      { text: "Pronto." },
    ]);
    let reads = 0;
    const { calls, messages } = await run(
      model,
      {},
      {
        // Wanted at the veto before the review, gone by the read after it.
        stillWanted: async () => reads++ === 0,
      },
    );
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual([]);
    expect(model.seen).toHaveLength(1);
    expect(text(messages.at(-1))).toBe("");
  });

  test("a review that held ends the round with every call refused", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }, { name: "transferir" }] },
      { text: "Pronto." },
    ]);
    const { calls, messages } = await run(model, {}, { halted: () => true });
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual([]);
    expect(model.seen).toHaveLength(1);
    expect(messages.filter((m) => m.getType() === "tool")).toHaveLength(2);
    // Not a called-off turn: the caller still owns it and must reach the handover.
    expect(turnWasCalledOff(messages)).toBe(false);
    // Errors, not results: a refused read must not read as a source that answered.
    expect(
      messages
        .filter((m) => m.getType() === "tool")
        .map((m) => (m as ToolMessage).status),
    ).toEqual(["error", "error"]);
    expect(text(messages.at(-1))).toBe("");
  });

  test("the reply written beside an earlier call is reviewed, and a flagged one leaves the thread before the redo", async () => {
    const model = new BoundRecordingModel([
      {
        text: "Vou te passar para a equipe.",
        calls: [{ name: "buscar_pedido" }],
      },
      { text: "" },
      { text: "Seu pedido está em trânsito." },
    ]);
    const { messages, replies } = await run(
      model,
      {
        reply: (r) =>
          r === "Vou te passar para a equipe." ? REPLY_NOTE : null,
      },
      { recoversReply: () => true },
    );
    expect(replies).toEqual([
      "Vou te passar para a equipe.",
      "Seu pedido está em trânsito.",
    ]);
    expect(
      messages.some((m) => text(m) === "Vou te passar para a equipe."),
    ).toBe(false);
    expect(text(messages.at(-1))).toBe("Seu pedido está em trânsito.");
  });

  test("on a stalled turn the recovered reply is reviewed with no redo, and a flagged one leaves the thread", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }] },
    ]);
    const { messages, replies, canRedo } = await run(
      model,
      { reply: () => REPLY_NOTE },
      {
        recoversReply: () => true,
        history: [
          new HumanMessage("Cadê meu pedido?"),
          new AIMessage({
            content: "Vou te passar para a equipe.",
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_1_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_1_0",
            name: "buscar_pedido",
          }),
        ],
      },
    );
    expect([replies, canRedo]).toEqual([
      ["Vou te passar para a equipe."],
      [false],
    ]);
    expect(model.seen).toHaveLength(1);
    expect(
      messages.some((m) => text(m) === "Vou te passar para a equipe."),
    ).toBe(false);
  });

  test("on a stalled turn a recovered reply grounding refuses leaves the thread too", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }] },
    ]);
    const { messages } = await run(
      model,
      {},
      {
        recoversReply: () => true,
        grounding: () => "[Sistema] NOTA-FACTUAL",
        history: [
          new HumanMessage("Cadê meu pedido?"),
          new AIMessage({
            content: "Chega amanhã.",
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_1_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_1_0",
            name: "buscar_pedido",
          }),
        ],
      },
    );
    expect(model.seen).toHaveLength(1);
    expect(messages.some((m) => text(m) === "Chega amanhã.")).toBe(false);
  });

  // A stall ends the turn without a model call, and JSON written beside the earlier call was never
  // sent, so its draft leaves the thread here too, with the call kept.
  test("on a stalled turn a JSON draft beside the earlier call leaves the thread", async () => {
    const written = '{"customerMessage": "Já te passo."}';
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }] },
    ]);
    const { messages, replies, replyTurns } = await run(
      model,
      { reply: () => null },
      {
        recoversReply: () => true,
        history: [
          new HumanMessage("Cadê meu pedido?"),
          new AIMessage({
            content: written,
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_1_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_1_0",
            name: "buscar_pedido",
          }),
        ],
      },
    );
    // The review is asked about the silence, never about the JSON, and its turn does not hold it.
    expect(replies).toEqual([""]);
    expect(
      replyTurns.some((turn) => turn.some((m) => text(m) === written)),
    ).toBe(false);
    expect(model.seen).toHaveLength(1);
    expect(messages.some((m) => text(m) === written)).toBe(false);
    expect(
      messages.some((m) =>
        ((m as AIMessage).tool_calls ?? []).some((c) => c.id === "call_1_0"),
      ),
    ).toBe(true);
  });

  test("on a stalled turn a JSON draft is held back even when the review flags the silence", async () => {
    const written = '{"customerMessage": "Já te passo."}';
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }] },
    ]);
    const { messages, replies } = await run(
      model,
      { reply: () => REPLY_NOTE },
      {
        recoversReply: () => true,
        history: [
          new HumanMessage("Cadê meu pedido?"),
          new AIMessage({
            content: "Vou verificar.",
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_0_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_0_0",
            name: "buscar_pedido",
          }),
          new AIMessage({
            content: written,
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_1_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_1_0",
            name: "buscar_pedido",
          }),
        ],
      },
    );
    expect(replies).toEqual([""]);
    expect(messages.some((m) => text(m) === written)).toBe(false);
    // The older draft stays in the thread, and no review saw it, so the recovery does not reach it.
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  // What the silence retry was not shown, a redo is not shown either, nor the reviewer: the held
  // JSON draft counts as removed for the whole round.
  test("a redo after the silence retry is not shown the JSON draft the retry held back", async () => {
    const written = '{"customerMessage": "Já te passo."}';
    const model = new BoundRecordingModel([
      { text: written, calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "Primeira resposta." },
      { text: "Segunda resposta." },
    ]);
    const { messages, replyTurns, heldBack } = await run(
      model,
      { reply: (r) => (r === "Primeira resposta." ? REPLY_NOTE : null) },
      { recoversReply: () => true, retrySilence: () => true },
    );
    const showsJson = (ms: readonly BaseMessage[] | undefined) =>
      (ms ?? []).some((m) => text(m).includes(written));
    expect(model.seen).toHaveLength(4);
    expect(showsJson(model.seen[2])).toBe(false);
    expect(showsJson(model.seen[3])).toBe(false);
    expect(replyTurns.some(showsJson)).toBe(false);
    expect(heldBack()).toBe(1);
    expect(text(messages.at(-1))).toBe("Segunda resposta.");
    expect(messages.some((m) => text(m) === written)).toBe(false);
  });

  // A final answer in JSON spends the retry on itself, so the draft beside the call is held when
  // the review is asked about the silence, and a redo that answers does not leave it unreported.
  test("a JSON draft is held before the review of a silence whose redo then answers", async () => {
    const written = '{"customerMessage": "Já te passo."}';
    const model = new BoundRecordingModel([
      { text: written, calls: [{ name: "buscar_pedido" }] },
      { text: '{"reason": "remarcação"}' },
      { text: "" },
      { text: "Seu pedido está em trânsito." },
    ]);
    const { messages, replies, heldBack } = await run(
      model,
      { reply: (r) => (r === "" ? REPLY_NOTE : null) },
      { recoversReply: () => true, retrySilence: () => true },
    );
    expect(replies).toEqual(["", "Seu pedido está em trânsito."]);
    expect(heldBack()).toBe(2);
    expect(text(messages.at(-1))).toBe("Seu pedido está em trânsito.");
    expect(messages.some((m) => text(m) === written)).toBe(false);
  });

  test("the reviews of a grounding rewrite read the thread without the held JSON draft", async () => {
    const written = '{"customerMessage": "Já te passo."}';
    const model = new BoundRecordingModel([
      { text: written, calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "Seu pedido chega amanhã." },
      { text: "Seu pedido está em trânsito." },
    ]);
    const { replies, replyTurns } = await run(
      model,
      {},
      {
        recoversReply: () => true,
        retrySilence: () => true,
        grounding: (r) => (r === "Seu pedido chega amanhã." ? "REVISE" : null),
        groundingReReview: () => {},
      },
    );
    expect(replies).toContain("Seu pedido está em trânsito.");
    expect(
      replyTurns.some((turn) => turn.some((m) => text(m) === written)),
    ).toBe(false);
  });

  // The bug it catches: a stalled turn with nothing to recover ended unseen, so a rule's redo could
  // end in silence by repeating an answered call.
  test("on a stalled turn with nothing to recover the review is asked about the silence, with no redo", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "buscar_pedido" }] },
    ]);
    const { replies, canRedo } = await run(
      model,
      { reply: () => null },
      {
        recoversReply: () => true,
        history: [
          new HumanMessage("Cadê meu pedido?"),
          new AIMessage({
            content: "",
            tool_calls: [{ name: "buscar_pedido", args: {}, id: "call_1_0" }],
          }),
          new ToolMessage({
            content: '{"pedido":"123"}',
            tool_call_id: "call_1_0",
            name: "buscar_pedido",
          }),
        ],
      },
    );
    expect([replies, canRedo]).toEqual([[""], [false]]);
  });

  test("each write of a step is reviewed with the writes already admitted beside it", async () => {
    const model = new BoundRecordingModel([
      {
        text: "",
        calls: [
          { name: "consultar_agenda" },
          { name: "transferir" },
          { name: "consultar_agenda" },
        ],
      },
      { text: "Pronto." },
    ]);
    const { calls, alongside } = await run(model, {
      call: (name) => (name === "transferir" ? CALL_NOTE : null),
    });
    expect(calls).toEqual([
      "consultar_agenda",
      "transferir",
      "consultar_agenda",
    ]);
    // The vetoed transfer is not beside the third call: it will not run.
    expect(alongside).toEqual([[], ["consultar_agenda"], ["consultar_agenda"]]);
  });

  test("after a flagged recovered draft and a blank redo, the older draft delivery would recover is reviewed too", async () => {
    const model = new BoundRecordingModel([
      { text: "Rascunho antigo.", calls: [{ name: "buscar_pedido" }] },
      { text: "Rascunho novo.", calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "" },
    ]);
    // Two notes at most, as the gate's attempts would bound them.
    let notes = 2;
    const { messages, replies } = await run(
      model,
      { reply: () => (notes-- > 0 ? REPLY_NOTE : null) },
      { recoversReply: () => true },
    );
    // The last ask is the silence itself: with both drafts out nothing is left to send, and the
    // review is told, since a rule that sent the reply back does not let the turn end that way.
    expect(replies).toEqual(["Rascunho novo.", "Rascunho antigo.", ""]);
    // Neither flagged draft is left for the runtime to recover.
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  test("a factual-grounding rewrite is the text headed out, so the turn review reads it, with no redo left", async () => {
    const model = new BoundRecordingModel([
      { text: "Abre às 16h." },
      { text: "Abre às 18h. Prometo reembolso." },
    ]);
    const { replies, canRedo, messages } = await run(
      model,
      { reply: (r) => (r.includes("reembolso") ? REPLY_NOTE : null) },
      {
        grounding: (r) =>
          r === "Abre às 16h." ? "[Sistema] NOTA-FACTUAL" : null,
      },
    );
    expect([replies, canRedo]).toEqual([
      ["Abre às 16h.", "Abre às 18h. Prometo reembolso."],
      [true, false],
    ]);
    expect(model.seen).toHaveLength(2);
    expect(text(messages.at(-1))).toBe("Abre às 18h. Prometo reembolso.");
  });

  // The bug it catches: a refused draft whose sensitive call lived only in `invalid_tool_calls` was
  // replaced by a redo that names no tool, checkpointed without the mark, so the next turn exported
  // its text, which repeats the arguments.
  test("a redo of a draft that asked for a sensitive tool keeps the mark", async () => {
    const answers = [
      new AIMessage({
        content: "Consultando ARG-PRIVADO-31.",
        invalid_tool_calls: [
          {
            name: "consultar_cadastro",
            args: "{nome",
            id: "x1",
            error: "bad json",
          },
        ],
      }),
      new AIMessage("Seu cadastro é ARG-PRIVADO-31."),
    ];
    let i = 0;
    const model = {
      async invoke() {
        return answers[i++] ?? new AIMessage("");
      },
      bindTools() {
        return this;
      },
    };
    const lookup = markSensitiveTool(
      tool(async () => "x", {
        name: "consultar_cadastro",
        description: "cadastro",
        schema: z.object({}),
      }),
    );
    const checkpointer = new MemorySaver();
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer,
      tools: [lookup],
      reviewTurnReply: async (_turn, reply) =>
        reply.startsWith("Consultando")
          ? { instruction: REPLY_NOTE, feedback: REVIEWER_FEEDBACK }
          : null,
    });
    const config = { configurable: { thread_id: `tr-${Math.random()}` } };
    await graph.invoke(
      { messages: [new HumanMessage("Meu cadastro?")] },
      config,
    );
    expect(i).toBe(2);
    const stored = ((await buildThreadStateGraph(checkpointer).getState(config))
      .values.messages ?? []) as BaseMessage[];
    const redo = stored.find(
      (m) => text(m) === "Seu cadastro é ARG-PRIVADO-31.",
    );
    expect(redo?.additional_kwargs?.[SENSITIVE_KWARG]).toBe(true);
  });

  // And only that node's messages: a later round that asks for nothing sensitive writes its answer
  // unmarked, as the step and the result already carry the mark.
  test("the round after a sensitive call writes its own answer unmarked", async () => {
    const answers = [
      new AIMessage({
        content: "",
        tool_calls: [{ name: "consultar_cadastro", args: {}, id: "c1" }],
      }),
      new AIMessage("Pronto."),
    ];
    let i = 0;
    const model = {
      async invoke() {
        return answers[i++] ?? new AIMessage("");
      },
      bindTools() {
        return this;
      },
    };
    const lookup = markSensitiveTool(
      tool(async () => "x", {
        name: "consultar_cadastro",
        description: "cadastro",
        schema: z.object({}),
      }),
    );
    const checkpointer = new MemorySaver();
    const config = { configurable: { thread_id: `tr-${Math.random()}` } };
    await buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer,
      tools: [lookup],
    }).invoke({ messages: [new HumanMessage("Meu cadastro?")] }, config);
    const stored = ((await buildThreadStateGraph(checkpointer).getState(config))
      .values.messages ?? []) as BaseMessage[];
    const done = stored.find((m) => text(m) === "Pronto.");
    expect(done).toBeDefined();
    expect(done?.additional_kwargs?.[SENSITIVE_KWARG]).toBeUndefined();
  });

  // The bug it catches: a redo that failed after the review refused a recovered draft threw away
  // the draft's removal with the node's update, so the next turn read the refused text as said.
  test("a redo that fails still hands the caller the refused draft's removal to write", async () => {
    const model = new BoundRecordingModel([
      { text: "Rascunho recusado.", calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "", throws: true },
    ]);
    const checkpointer = new MemorySaver();
    const unwritten: UnwrittenReplacement[][] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer,
      tools: [buscarPedido, transferir],
      recoversReply: () => true,
      reviewTurnReply: async (_turn, reply) =>
        reply === "Rascunho recusado."
          ? { instruction: REPLY_NOTE, feedback: REVIEWER_FEEDBACK }
          : null,
      onUnwrittenReplacements: (r) => {
        unwritten.push(r);
      },
    });
    const config = { configurable: { thread_id: `tr-${Math.random()}` } };
    await expect(
      graph.invoke(
        { messages: [new HumanMessage("Cadê meu pedido?")] },
        config,
      ),
    ).rejects.toThrow("provider error");
    expect(model.seen).toHaveLength(3);
    const said = async () =>
      (
        ((await buildThreadStateGraph(checkpointer).getState(config)).values
          .messages ?? []) as BaseMessage[]
      ).some((m) => text(m) === "Rascunho recusado.");
    expect(await said()).toBe(true);
    expect(unwritten).toHaveLength(1);
    const drafts = unwritten[0] ?? [];
    expect(drafts.map((d) => [text(d.original), text(d.replacement)])).toEqual([
      ["Rascunho recusado.", ""],
    ]);
    const threadId = config.configurable.thread_id;
    // Another invoke reading the thread: nothing is written over it.
    markTurnInFlight(threadId);
    try {
      expect(
        await writeUnwrittenReplacements({
          checkpointer,
          graphThreadId: threadId,
          drafts,
        }),
      ).toBe("busy");
    } finally {
      clearTurnInFlight(threadId);
    }
    expect(await said()).toBe(true);
    // A message rewritten since the node read it is left as it is now: its text, only its calls,
    // or only its usage or name, which the replacement would put back as they were.
    const [draft] = drafts;
    const stored = draft?.original as AIMessage;
    const readAs = (over: Partial<AIMessage>) =>
      new AIMessage({
        id: stored.id,
        content: stored.content,
        tool_calls: stored.tool_calls,
        invalid_tool_calls: stored.invalid_tool_calls,
        additional_kwargs: stored.additional_kwargs,
        response_metadata: stored.response_metadata,
        ...(stored.usage_metadata
          ? { usage_metadata: stored.usage_metadata }
          : {}),
        ...over,
      });
    for (const read of [
      new AIMessage({ id: draft?.original.id, content: "outro" }),
      new AIMessage({ id: draft?.original.id, content: "Rascunho recusado." }),
      readAs({
        usage_metadata: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
      readAs({ name: "outro-nome" }),
    ])
      expect(
        await writeUnwrittenReplacements({
          checkpointer,
          graphThreadId: threadId,
          drafts: draft
            ? [{ original: read, replacement: draft.replacement }]
            : [],
        }),
      ).toBe(0);
    expect(await said()).toBe(true);
    // Positive control for the reads above: the same copy with nothing changed is written.
    expect(
      await writeUnwrittenReplacements({
        checkpointer,
        graphThreadId: threadId,
        drafts: draft
          ? [{ original: readAs({}), replacement: draft.replacement }]
          : [],
      }),
    ).toBe(1);
    expect(await said()).toBe(false);
    // The call stays, answered, so the thread is still one a provider takes.
    const kept = (
      (await buildThreadStateGraph(checkpointer).getState(config)).values
        .messages as BaseMessage[]
    ).filter((m) => m.getType() === "tool");
    expect(kept.map((m) => (m as ToolMessage).name)).toEqual(["buscar_pedido"]);
  });

  // The bug it catches: the node read the dangling-call repaired copy of the draft and handed it
  // over as the original, so the stored message, which still carries the unanswered call, never
  // matched it and the refused text stayed.
  test("a refused draft beside a call that never ran is taken out when the redo fails", async () => {
    const model = new BoundRecordingModel([
      { text: "" },
      { text: "", throws: true },
    ]);
    const checkpointer = new MemorySaver();
    const unwritten: UnwrittenReplacement[][] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer,
      tools: [buscarPedido],
      recoversReply: () => true,
      reviewTurnReply: async (_turn, reply) =>
        reply === "Rascunho recusado."
          ? { instruction: REPLY_NOTE, feedback: REVIEWER_FEEDBACK }
          : null,
      onUnwrittenReplacements: (r) => {
        unwritten.push(r);
      },
    });
    const config = { configurable: { thread_id: `tr-${Math.random()}` } };
    // The draft was written beside two calls, and only one has a result: the other never ran.
    await expect(
      graph.invoke(
        {
          messages: [
            new HumanMessage("Cadê meu pedido?"),
            new AIMessage({
              content: "Rascunho recusado.",
              tool_calls: [
                { name: "buscar_pedido", args: {}, id: "feita" },
                { name: "buscar_pedido", args: {}, id: "perdida" },
              ],
            }),
            new ToolMessage({
              content: '{"pedido":"123"}',
              tool_call_id: "feita",
              name: "buscar_pedido",
            }),
          ],
        },
        config,
      ),
    ).rejects.toThrow("provider error");
    const stored = async () =>
      (
        ((await buildThreadStateGraph(checkpointer).getState(config)).values
          .messages ?? []) as BaseMessage[]
      ).find((m) => m.getType() === "ai") as AIMessage | undefined;
    // Nothing of the failed node reached the checkpoint: the draft is there with both calls.
    expect(text(await stored())).toBe("Rascunho recusado.");
    expect((await stored())?.tool_calls?.map((c) => c.id)).toEqual([
      "feita",
      "perdida",
    ]);
    const drafts = unwritten[0] ?? [];
    expect(
      drafts.map((d) => (d.original as AIMessage).tool_calls?.map((c) => c.id)),
    ).toEqual([["feita", "perdida"]]);
    expect(
      await writeUnwrittenReplacements({
        checkpointer,
        graphThreadId: config.configurable.thread_id,
        drafts,
      }),
    ).toBe(1);
    // Only the text is out: the calls stay as stored, since a result for the one that never ran can
    // still land before the write, and the next node repairs it if it is still unanswered.
    expect(text(await stored())).toBe("");
    expect((await stored())?.tool_calls?.map((c) => c.id)).toEqual([
      "feita",
      "perdida",
    ]);
  });

  // A draft held back for carrying JSON keeps its mark when the node fails after holding it: the
  // mark is what stops a recovery from reaching an older draft.
  test("a JSON draft held back before the node fails is handed over still marked", async () => {
    const model = new BoundRecordingModel([
      { text: '{"pedido":"123"}', calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "", throws: true },
    ]);
    const unwritten: UnwrittenReplacement[][] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [buscarPedido],
      recoversReply: () => true,
      // The silence that follows the held draft is sent back once, and the redo fails.
      reviewTurnReply: async () =>
        model.seen.length === 2
          ? { instruction: REPLY_NOTE, feedback: REVIEWER_FEEDBACK }
          : null,
      onUnwrittenReplacements: (r) => {
        unwritten.push(r);
      },
    });
    await expect(
      graph.invoke(
        { messages: [new HumanMessage("Cadê meu pedido?")] },
        { configurable: { thread_id: `tr-${Math.random()}` } },
      ),
    ).rejects.toThrow("provider error");
    expect(
      (unwritten[0] ?? []).map((d) => [
        text(d.original),
        text(d.replacement),
        isJsonHeld(d.replacement),
      ]),
    ).toEqual([['{"pedido":"123"}', "", true]]);
  });

  // A redo that fails with nothing taken out hands over nothing.
  test("a failure before any removal hands the caller nothing", async () => {
    const model = new BoundRecordingModel([{ text: "", throws: true }]);
    const unwritten: UnwrittenReplacement[][] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [buscarPedido],
      reviewTurnReply: async () => null,
      onUnwrittenReplacements: (r) => {
        unwritten.push(r);
      },
    });
    await expect(
      graph.invoke(
        { messages: [new HumanMessage("Oi")] },
        { configurable: { thread_id: `tr-${Math.random()}` } },
      ),
    ).rejects.toThrow("provider error");
    expect(unwritten).toEqual([]);
  });

  // The bug it catches: the rewrite's review was not told which tools the rewrite could call, so a
  // rewrite bound to no tool, or only to grounding's sources, read as one that skipped a write.
  test("a grounding rewrite is reviewed with the tools the rewrite could call", async () => {
    // The plan's sources bind only while its cap has room: with none left, the rewrite has no tool.
    for (const [sources, max, callable] of [
      [undefined, 0, []],
      [["buscar_pedido"], 1, ["buscar_pedido"]],
      [["buscar_pedido"], 0, []],
    ] as const) {
      const model = new BoundRecordingModel([
        { text: "Abre às 16h." },
        { text: "Abre às 18h." },
      ]);
      const { replies, callables } = await run(
        model,
        {},
        {
          grounding: (r) =>
            r === "Abre às 16h." ? "[Sistema] NOTA-FACTUAL" : null,
          groundingReReview: () => {},
          groundingSources: sources ? [...sources] : undefined,
          groundingMaxCalls: max,
        },
      );
      expect(model.bound[1]).toEqual([...callable]);
      expect([replies, callables]).toEqual([
        ["Abre às 16h.", "Abre às 18h."],
        [undefined, [...callable]],
      ]);
    }
  });

  test("a blank redo gets the one silence retry, and what it writes is reviewed", async () => {
    const model = new BoundRecordingModel([
      { text: "Vou te passar para a equipe." },
      { text: "" },
      { text: "Qual é o número do seu pedido?" },
    ]);
    const { replies, messages } = await run(
      model,
      {
        reply: (r) =>
          r === "Vou te passar para a equipe." ? REPLY_NOTE : null,
      },
      { retrySilence: () => true },
    );
    expect(replies).toEqual([
      "Vou te passar para a equipe.",
      "Qual é o número do seu pedido?",
    ]);
    expect(text(messages.at(-1))).toBe("Qual é o número do seu pedido?");
    // The retry carries the reviewer's note: the correction is not lost on the way.
    expect(
      model.seen[2]?.some(
        (m) => m.getType() === "system" && text(m).includes(REPLY_NOTE),
      ),
    ).toBe(true);
  });

  // A reply carrying JSON is taken out before the review reads it: the reviewer never judges the
  // JSON, it judges what the one retry wrote instead.
  test("a JSON answer is retried before the review, and the review reads only the retry's text", async () => {
    const model = new BoundRecordingModel([
      { text: '{"customerMessage": "Vou te passar.", "reason": "x"}' },
      { text: "Qual é o número do seu pedido?" },
    ]);
    const { replies, messages } = await run(
      model,
      { reply: () => null },
      { retrySilence: () => true },
    );
    expect(replies).toEqual(["Qual é o número do seu pedido?"]);
    expect(text(messages.at(-1))).toBe("Qual é o número do seu pedido?");
  });

  test("a redo that writes JSON takes the one retry, and what the retry writes is reviewed", async () => {
    const model = new BoundRecordingModel([
      { text: "Vou te passar para a equipe." },
      { text: 'Certo: {"customerMessage": "Já te passo."}' },
      { text: "Qual é o número do seu pedido?" },
    ]);
    const { replies, messages } = await run(
      model,
      {
        reply: (r) =>
          r === "Vou te passar para a equipe." ? REPLY_NOTE : null,
      },
      { retrySilence: () => true },
    );
    expect(replies).toEqual([
      "Vou te passar para a equipe.",
      "Qual é o número do seu pedido?",
    ]);
    expect(text(messages.at(-1))).toBe("Qual é o número do seu pedido?");
  });

  test("a skip_reply the review vetoed is no declared silence, so a blank answer gets the silence retry", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "skip_reply" }] },
      { text: "" },
      { text: "Posso ajudar em mais alguma coisa?" },
    ]);
    const { messages } = await run(
      model,
      { call: (name) => (name === "skip_reply" ? CALL_NOTE : null) },
      { retrySilence: () => true },
    );
    expect(ran).toEqual([]);
    expect(model.seen).toHaveLength(3);
    expect(text(messages.at(-1))).toBe("Posso ajudar em mais alguma coisa?");
  });

  test("the text beside a vetoed skip_reply is still a reply the runtime recovers, and it is reviewed", async () => {
    const model = new BoundRecordingModel([
      { text: "Até logo!", calls: [{ name: "skip_reply" }] },
      { text: "" },
    ]);
    const { replies, messages } = await run(
      model,
      { call: (name) => (name === "skip_reply" ? CALL_NOTE : null) },
      { recoversReply: () => true },
    );
    expect(replies).toEqual(["Até logo!"]);
    expect(replyWrittenThisTurn(messages)).toBe("Até logo!");
  });

  // The bug it catches: a redo that answers nothing ended the turn unseen, so a rule's correction
  // could be escaped by saying nothing. The review is asked about the silence, and its note is a redo.
  test("a redo that stays blank is put to the review as silence, and a note asks again", async () => {
    const model = new BoundRecordingModel([
      { text: "Vou te passar para a equipe." },
      { text: "" },
      { text: "" },
      { text: "Qual é o número do seu pedido?" },
    ]);
    let silences = 0;
    const { replies, messages } = await run(
      model,
      {
        reply: (r) =>
          r === "Vou te passar para a equipe." || (r === "" && silences++ === 0)
            ? REPLY_NOTE
            : null,
      },
      { retrySilence: () => true },
    );
    expect(replies).toEqual([
      "Vou te passar para a equipe.",
      "",
      "Qual é o número do seu pedido?",
    ]);
    expect(text(messages.at(-1))).toBe("Qual é o número do seu pedido?");
  });

  test("the reviewer judges against the instructions the graph gives the model, standing notices included", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "transferir" }] },
      { text: "Pronto." },
    ]);
    const { instructions, tools, readTools } = await run(
      model,
      {},
      { standingNotices: ["[Sistema] AVISO-DO-TURNO"] },
    );
    expect(instructions).toEqual(["PROMPT\n\n[Sistema] AVISO-DO-TURNO"]);
    // And the write tools it binds, each with the description the model was given.
    expect(tools).toEqual([
      {
        consultar_agenda: "agenda",
        transferir: "transfere",
        skip_reply: "silêncio",
      },
    ]);
    // The read-only ones apart: never reviewed, still described.
    expect(readTools).toEqual([{ buscar_pedido: "pedido" }]);
  });

  test("the spoken-reply notice of a step reaches both of its reviews", async () => {
    const model = new BoundRecordingModel([
      { text: "", calls: [{ name: "transferir" }] },
      { text: "Pronto." },
    ]);
    // The notice changes from one round to the next: each review reads the one its step was given.
    const notices = ["[Sistema] AVISO-DE-VOZ-1", "[Sistema] AVISO-DE-VOZ-2"];
    let round = 0;
    const { instructions, replyInstructions } = await run(
      model,
      {},
      { spokenNotice: () => notices[round++] ?? null },
    );
    expect(instructions).toEqual(["PROMPT\n\n[Sistema] AVISO-DE-VOZ-1"]);
    expect(replyInstructions).toEqual(["PROMPT\n\n[Sistema] AVISO-DE-VOZ-2"]);
  });

  // The bug it catches: a call `ToolNode` refused before any handler ran read as status="error",
  // a call that may have taken effect, so a reply saying it did not happen looked unproven.
  // The bug it catches: an id-less call that reported it did nothing and then failed came back as a
  // plain error, so the memory remembered a known no-op as an uncertain outcome.
  test("an id-less call that did nothing and failed keeps the fact on its error", async () => {
    const atualizar = failableTool(
      async () => {
        scopedNoEffect()("atualizar");
        return toolFailure("Campo recusado.");
      },
      { name: "atualizar", description: "atualiza", schema: z.object({}) },
    );
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        { text: "", calls: [{ name: "atualizar", noId: true }] },
        { text: "Pronto." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [atualizar],
    });
    const out = await graph.invoke(
      { messages: [new HumanMessage("Muda meu email")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    const result = (out.messages as BaseMessage[]).find(
      (m) => m.getType() === "tool",
    ) as ToolMessage;
    expect([result.status, reportedNoEffect(result)]).toEqual(["error", true]);
  });

  test("a call to a missing tool, or with arguments the schema rejects, is marked as never run", async () => {
    const agendar = tool(
      async () => {
        ran.push("agendar");
        return "ok";
      },
      {
        name: "agendar",
        description: "agenda",
        schema: z.object({ dia: z.string() }),
      },
    );
    // A handler that ran and failed with the very words of a schema refusal: its effect is unknown,
    // so the text alone must not mark it.
    const imita = tool(
      async () => {
        ran.push("imita");
        throw new Error(
          'Received tool input did not match expected schema. Tool "imita" not found.',
        );
      },
      { name: "imita", description: "imita", schema: z.object({}) },
    );
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        {
          text: "",
          calls: [
            { name: "inexistente" },
            { name: "agendar", args: { dia: 3 } },
            { name: "transferir" },
            { name: "imita" },
          ],
        },
        { text: "Pronto." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [agendar, transferir, imita],
    });
    ran.length = 0;
    const out = await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    const results = (out.messages as BaseMessage[]).filter(
      (m) => m.getType() === "tool",
    ) as ToolMessage[];
    expect(results.map((r) => [r.name, isUnranToolResult(r)])).toEqual([
      ["inexistente", true],
      ["agendar", true],
      ["transferir", false],
      ["imita", false],
    ]);
    expect(results.at(-1)?.status).toBe("error");
    expect(ran).toEqual(["transferir", "imita"]);
  });

  // The bug it catches: a turn lost during the first review of a batch still paid one review per
  // write left in it.
  // And the one it caused: the batch was left to a later read, which a fence that answers wanted
  // again (the bot reassigned, an ownership read that failed) passed, running an unreviewed write.
  test("a turn lost during a review refuses the whole batch on that read", async () => {
    let asked = 0;
    const { calls, messages } = await run(
      new BoundRecordingModel([
        {
          text: "",
          calls: [{ name: "transferir" }, { name: "consultar_agenda" }],
        },
        { text: "Pronto." },
      ]),
      {},
      // Wanted before the batch, lost between the two reviews, wanted again from then on.
      { stillWanted: async () => asked++ !== 1 },
    );
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual([]);
    expect(asked).toBe(2);
    expect(turnWasCalledOff(messages)).toBe(true);
    const results = messages.filter((m) => m.getType() === "tool");
    expect(results).toHaveLength(2);
    expect(results.every((m) => isCalledOffToolResult(m))).toBe(true);
  });

  test("the tools are described for the reviewer only when a review hook is passed", () => {
    let reads = 0;
    const counted = Object.create(transferir, {
      schema: {
        get() {
          reads++;
          return z.object({});
        },
      },
    }) as typeof transferir;
    const build = (hooked: boolean) =>
      buildAgentGraph({
        primary: { provider: "openai", model: "test-model" },
        model: new BoundRecordingModel([]) as unknown as BaseChatModel,
        systemPrompt: "PROMPT",
        checkpointer: new MemorySaver(),
        tools: [counted],
        ...(hooked ? { reviewCall: async () => null } : {}),
      });
    build(false);
    expect(reads).toBe(0);
    build(true);
    expect(reads).toBeGreaterThan(0);
  });

  test("each review is told the call's place in the step as the model wrote it", async () => {
    const { indexes } = await run(
      new BoundRecordingModel([
        {
          text: "",
          calls: [
            { name: "buscar_pedido" },
            { name: "transferir" },
            { name: "consultar_agenda" },
          ],
        },
        { text: "Pronto." },
      ]),
      {},
    );
    expect(indexes).toEqual([1, 2]);
  });

  test("a call's place counts a call the graph set aside before the review", async () => {
    const write = (name: string) =>
      tool(async () => name, { name, description: name, schema: z.object({}) });
    const indexes: (number | undefined)[] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        {
          text: "",
          calls: [
            { name: "handoff_to_human" },
            { name: "resolve_conversation" },
            { name: "agendar" },
          ],
        },
        { text: "Pronto." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [
        write("handoff_to_human"),
        write("resolve_conversation"),
        write("agendar"),
      ],
      reviewCall: async (_turn, _call, o) => {
        indexes.push(o?.index);
        return null;
      },
    });
    await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    // The handoff is answered as contradicted and left out of the reviewed view.
    expect(indexes).toEqual([1, 2]);
  });

  // The bug it catches: a turn lost while the reply was being reviewed still paid a redo, a model
  // call whose answer nobody would send.
  test("a turn lost during the reply's review asks for no redo", async () => {
    let reviewed = false;
    const model = new BoundRecordingModel([
      { text: "Transferi você." },
      { text: "NUNCA-PEDIDO" },
    ]);
    const { messages, replies } = await run(
      model,
      {
        reply: () => {
          reviewed = true;
          return REPLY_NOTE;
        },
      },
      { stillWanted: async () => !reviewed },
    );
    expect(replies).toEqual(["Transferi você."]);
    expect(model.seen).toHaveLength(1);
    expect(messages.map(text)).not.toContain("Transferi você.");
    expect(text(messages.at(-1))).toBe("");
    // Called off on the marker the caller reads, whatever the fence says by delivery.
    expect(turnWasCalledOff(messages)).toBe(true);
  });

  // The bug it catches: the exit left the recovered draft the review refused in the thread, and an
  // ordinary empty answer, so a caller whose fence said wanted again recovered and sent it.
  test("a turn lost during the review of a recovered draft takes the draft out and is called off", async () => {
    let reviewed = false;
    const model = new BoundRecordingModel([
      {
        text: "Vou transferir você agora.",
        calls: [{ name: "buscar_pedido" }],
      },
      { text: "" },
      { text: "NUNCA-PEDIDO" },
    ]);
    const { messages, replies } = await run(
      model,
      {
        reply: () => {
          reviewed = true;
          return REPLY_NOTE;
        },
      },
      {
        recoversReply: () => true,
        // Lost only for the read after the review: the owner is back by delivery.
        stillWanted: (() => {
          let reads = 0;
          return async () => !(reviewed && reads++ === 0);
        })(),
      },
    );
    expect(replies).toEqual(["Vou transferir você agora."]);
    expect(model.seen).toHaveLength(2);
    expect(turnWasCalledOff(messages)).toBe(true);
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  // The bug it catches: the reply's review read the window the history ceiling cut, which keeps only
  // the last customer message, so a long request before a short clarification never reached it.
  test("the reply's review reads the customer's messages from the untrimmed thread", async () => {
    const long = `PEDIDO-LONGO ${"palavra ".repeat(400)}`;
    const { replyTurns } = await run(
      new BoundRecordingModel([{ text: "Certo." }]),
      {},
      {
        history: [new HumanMessage(long), new HumanMessage("ESCLARECIMENTO")],
        maxHistoryTokens: 20,
      },
    );
    const seen = customerTurn(replyTurns[0] ?? []).messages.map((m) => m.text);
    expect(seen).toEqual([long.trim(), "ESCLARECIMENTO"]);
  });

  // The bug it catches: an MCP adapter that refused the arguments before sending them read as a
  // call of unknown effect, beside a server failure that may have written.
  test("an MCP argument refusal is marked as never run, a server failure is not", async () => {
    const mcpError = (message: string, cause?: Error) => {
      const e = new Error(message, cause ? { cause } : undefined);
      e.name = "ToolException";
      return e;
    };
    const zod = Object.assign(new Error("bad"), { name: "ZodError" });
    const recusa = tool(
      async () => {
        throw mcpError("Invalid arguments for MCP tool recusa: x", zod);
      },
      { name: "recusa", description: "mcp", schema: z.object({}) },
    );
    const servidor = tool(
      async () => {
        throw mcpError("Error calling tool servidor: 500", zod);
      },
      { name: "servidor", description: "mcp", schema: z.object({}) },
    );
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        { text: "", calls: [{ name: "recusa" }, { name: "servidor" }] },
        { text: "Pronto." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [recusa, servidor],
    });
    const out = await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    const results = (out.messages as BaseMessage[]).filter(
      (m) => m.getType() === "tool",
    ) as ToolMessage[];
    expect(
      results.map((r) => [r.name, r.status, isUnranToolResult(r)]),
    ).toEqual([
      ["recusa", "error", true],
      ["servidor", "error", false],
    ]);
  });

  // The bug it catches: a review that held on the first write still paid a review per write left,
  // and an ownership read between them, before the batch was refused.
  test("a review that halts the batch refuses it at once, with one ownership read", async () => {
    let asked = 0;
    let judged = 0;
    const { calls, messages } = await run(
      new BoundRecordingModel([
        {
          text: "",
          calls: [{ name: "transferir" }, { name: "consultar_agenda" }],
        },
        { text: "Pronto." },
      ]),
      {
        call: () => {
          judged++;
          return null;
        },
      },
      {
        // The first review held.
        halted: () => judged > 0,
        stillWanted: async () => {
          asked++;
          return true;
        },
      },
    );
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual([]);
    // The read before the batch, and the one after the review that halted.
    expect(asked).toBe(2);
    const results = messages.filter((m) => m.getType() === "tool");
    expect(results).toHaveLength(2);
    expect(results.every((m) => isUnranToolResult(m))).toBe(true);
    // Held, since the turn is still ours: the caller applies the fallback.
    expect(results.some((m) => isCalledOffToolResult(m))).toBe(false);
    expect(turnWasCalledOff(messages)).toBe(false);
  });

  // The bug it catches: an owner change during the review that halted went unread, so a stale turn
  // applied its fallback (a handoff) to a conversation it no longer owned.
  test("a review that halts while the turn was lost refuses the batch as called off", async () => {
    let judged = 0;
    const { calls, messages } = await run(
      new BoundRecordingModel([
        {
          text: "",
          calls: [{ name: "transferir" }, { name: "consultar_agenda" }],
        },
        { text: "Pronto." },
      ]),
      {
        call: () => {
          judged++;
          return null;
        },
      },
      {
        halted: () => judged > 0,
        // Ours before the batch, lost by the read after the review.
        stillWanted: async () => judged === 0,
      },
    );
    expect(calls).toEqual(["transferir"]);
    expect(ran).toEqual([]);
    expect(turnWasCalledOff(messages)).toBe(true);
    const results = messages.filter((m) => m.getType() === "tool");
    expect(results.every((m) => isCalledOffToolResult(m))).toBe(true);
  });

  // The bug it catches: past the tool-call limit the model answers with no tools and an instruction
  // to reply with what it has, and the reviewer, told neither, flagged the reply for a call it could
  // not make.
  test("past the tool-call limit the reply's review is told the round's tools and the limit", async () => {
    const seen: { callable?: readonly string[]; instructions?: string }[] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        { text: "", calls: [{ name: "transferir" }] },
        { text: "Respondo com o que tenho." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [buscarPedido, transferir],
      maxToolCalls: 1,
      reviewCall: async () => null,
      reviewTurnReply: async (_turn, _reply, o) => {
        seen.push({ callable: o?.callable, instructions: o?.instructions });
        return null;
      },
    });
    await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.callable).toEqual([]);
    expect(seen[0]?.instructions).toContain(
      "não há mais ferramentas disponíveis",
    );
  });

  // The bug it catches: a draft recovered from an earlier round, with the whole toolset, was
  // reviewed as if written in the capped round, so it passed for skipping a call it could make.
  test("a recovered draft is not reviewed with the capped round's tools", async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const told: string[] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        { text: "RASCUNHO-ANTERIOR", calls: [{ name: "buscar_pedido" }] },
        { text: "" },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [buscarPedido, transferir],
      maxToolCalls: 1,
      recoversReply: () => true,
      reviewCall: async () => null,
      reviewTurnReply: async (_turn, _reply, o) => {
        seen.push(o?.callable);
        told.push(o?.instructions ?? "");
        return null;
      },
    });
    await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    expect(seen).toEqual([undefined]);
    // Nor with the limit's instruction, which that draft was written without.
    expect(told[0]).not.toContain("não há mais ferramentas disponíveis");
  });

  // The bug it catches: the redo a capped round asks is bound the same, and its text was reviewed
  // as if every tool were there.
  test("a redo in the capped round keeps the round's tools", async () => {
    const seen: (readonly string[] | undefined)[] = [];
    let reviews = 0;
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: new BoundRecordingModel([
        { text: "", calls: [{ name: "transferir" }] },
        { text: "Primeira." },
        { text: "Segunda." },
      ]) as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [buscarPedido, transferir],
      maxToolCalls: 1,
      reviewCall: async () => null,
      reviewTurnReply: async (_turn, _reply, o) => {
        seen.push(o?.callable);
        return reviews++ === 0
          ? { instruction: REPLY_NOTE, feedback: REVIEWER_FEEDBACK }
          : null;
      },
    });
    await graph.invoke(
      { messages: [new HumanMessage("Oi")] },
      { configurable: { thread_id: `tr-${Math.random()}` } },
    );
    expect(seen).toEqual([[], []]);
  });

  test("ownership is read again after a batch only when a review ran in it", async () => {
    const reads = async (first: { name: string }[]) => {
      let asked = 0;
      await run(
        new BoundRecordingModel([
          { text: "", calls: first },
          { text: "Pronto." },
        ]),
        {},
        {
          stillWanted: async () => {
            asked++;
            return true;
          },
        },
      );
      return asked;
    };
    // A read alone: the one read before the batch, nothing awaited after it.
    expect(await reads([{ name: "buscar_pedido" }])).toBe(1);
    // A write: read again once its review answered.
    expect(await reads([{ name: "transferir" }])).toBe(2);
  });

  test("a held review of a grounding rewrite stops grounding from reviewing it again", async () => {
    const model = new BoundRecordingModel([
      { text: "Abre às 16h." },
      { text: "Abre às 18h." },
    ]);
    let held = false;
    let reReviewed = 0;
    await run(
      model,
      {
        reply: (r) => {
          if (r === "Abre às 18h.") held = true;
          return null;
        },
      },
      {
        grounding: (r) =>
          r === "Abre às 16h." ? "[Sistema] NOTA-FACTUAL" : null,
        groundingReReview: () => {
          reReviewed++;
        },
        halted: () => held,
      },
    );
    expect(reReviewed).toBe(0);
  });

  test("two id-less calls to one tool keep their own results, the admitted one first and the veto second", async () => {
    const model = new BoundRecordingModel([
      {
        text: "",
        calls: [
          { name: "transferir", args: { equipe: "vendas" }, noId: true },
          { name: "transferir", args: { equipe: "suporte" }, noId: true },
        ],
      },
      { text: "Pronto." },
    ]);
    let reviewed = 0;
    const { messages } = await run(model, {
      call: () => (reviewed++ === 1 ? CALL_NOTE : null),
    });
    expect(ran).toEqual(["transferir"]);
    expect(
      messages
        .filter((m) => m.getType() === "tool")
        .map((m) => (isUnranToolResult(m) ? "veto" : text(m))),
    ).toEqual(["transferido", "veto"]);
  });

  test("a grounding rewrite after a refused recovered draft does not read that draft back", async () => {
    const model = new BoundRecordingModel([
      { text: "Rascunho recusado.", calls: [{ name: "buscar_pedido" }] },
      { text: "" },
      { text: "Abre às 16h." },
      { text: "Abre às 18h." },
    ]);
    const { messages } = await run(
      model,
      { reply: (r) => (r === "Rascunho recusado." ? REPLY_NOTE : null) },
      {
        recoversReply: () => true,
        grounding: (r) =>
          r === "Abre às 16h." ? "[Sistema] NOTA-FACTUAL" : null,
      },
    );
    expect(model.seen).toHaveLength(4);
    expect(
      model.seen[3]?.some(
        (m) => m.getType() === "ai" && text(m).includes("Rascunho recusado."),
      ),
    ).toBe(false);
    expect(text(messages.at(-1))).toBe("Abre às 18h.");
  });
});

// The bug it catches: the answers set aside pooled by kind of refusal, not by call, so with a
// repeated id a vetoed write took the contradicted handoff's answer and the handoff took the veto.
describe("answers set aside keep their call", () => {
  test("a veto and a contradicted handoff sharing an id each stay with their own call", async () => {
    const named = (name: string) =>
      tool(async () => "feito", {
        name,
        description: name,
        schema: z.object({}),
      });
    const steps: AIMessage[] = [
      new AIMessage({
        content: "",
        tool_calls: [
          { name: "agendar", args: {}, id: "x" },
          { name: "resolve_conversation", args: {}, id: "r" },
          { name: "handoff_to_human", args: {}, id: "x" },
        ],
      }),
    ];
    let n = 0;
    const model = {
      async invoke() {
        return steps[n++] ?? new AIMessage("ok");
      },
      bindTools() {
        return this;
      },
    };
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [
        named("agendar"),
        named("resolve_conversation"),
        named("handoff_to_human"),
      ],
      maxToolCalls: 5,
      reviewCall: async (_turn, call) =>
        call.name === "agendar" ? CALL_NOTE : null,
    });
    const result = await graph.invoke(
      { messages: [new HumanMessage("encerra")] },
      { configurable: { thread_id: `ids-${Math.random()}` } },
    );
    const answers = (result.messages as BaseMessage[])
      .filter((m) => m.getType() === "tool")
      .map((m) => [
        (m as ToolMessage).name,
        contentToText(m.content).slice(0, 14),
      ]);
    expect(answers).toEqual([
      ["agendar", CALL_NOTE.slice(0, 14)],
      ["resolve_conversation", "feito"],
      ["handoff_to_human", "Not transferre"],
    ]);
  });
});
