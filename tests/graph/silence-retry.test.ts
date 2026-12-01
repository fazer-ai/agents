import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import {
  buildAgentGraph,
  JSON_REPLY_RETRY_MARK,
  replyWrittenThisTurn,
  SILENCE_RETRY_MARK,
  type SilenceRetryInfo,
} from "@/graph/graph";
import { contentToText } from "@/graph/message-text";
import { SKIP_REPLY_TOOL, writesJson } from "@/graph/silence";
import { buildNativeTools } from "@/graph/tools/native";
import { ScriptedSilenceModel } from "../utils/scripted-models";

// A reactive turn that ends with nothing for the customer, no handoff and no `skip_reply` is asked
// ONCE more, in the same round, with a late system instruction naming both exits: answer, or declare
// the silence. Most such turns are correct but undeclared silences after a thank-you, so the
// instruction must not push the model into replying to a thank-you.

const noopTool = tool(async () => "feito", {
  name: "set_labels",
  description: "labels",
  schema: z.object({}),
});

function realSkipTool(): StructuredToolInterface {
  const t = buildNativeTools({ client: {} as never, conversationId: 1 }, [
    SKIP_REPLY_TOOL,
  ]).find((x) => x.name === SKIP_REPLY_TOOL);
  if (!t) throw new Error("skip_reply is not in the native catalog");
  return t;
}

const carriesRetry = (round: BaseMessage[] | undefined) =>
  (round ?? []).some((m) =>
    contentToText(m.content).includes(SILENCE_RETRY_MARK),
  );

async function run(
  model: ScriptedSilenceModel,
  opts: {
    retrySilence?: () => boolean;
    provider?: string;
    tools?: StructuredToolInterface[];
    thread?: string;
    noReplyChannel?: boolean;
    maxToolCalls?: number;
    history?: BaseMessage[];
    allowJsonReply?: boolean;
  } = {},
) {
  const retries: SilenceRetryInfo[] = [];
  let heldBack = 0;
  const checkpointer = new MemorySaver();
  const graph = buildAgentGraph({
    primary: { provider: opts.provider ?? "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "PROMPT",
    checkpointer,
    tools: opts.tools ?? [noopTool, realSkipTool()],
    retrySilence: opts.retrySilence,
    onSilenceRetry: (info) => retries.push(info),
    onJsonHeldBack: () => {
      heldBack++;
    },
    allowJsonReply: opts.allowJsonReply,
    // As a live turn: the runtime recovers a reply written beside an earlier call.
    recoversReply: () => true,
    noReplyChannel: opts.noReplyChannel,
    maxToolCalls: opts.maxToolCalls,
  });
  const thread = opts.thread ?? "t-885";
  const out = await graph.invoke(
    { messages: opts.history ?? [new HumanMessage("Muito obrigada!")] },
    { configurable: { thread_id: thread } },
  );
  return {
    out,
    retries,
    heldBack: () => heldBack,
    messages: out.messages as BaseMessage[],
  };
}

const lastText = (messages: BaseMessage[]) =>
  contentToText((messages.at(-1) as AIMessage).content).trim();

describe("unexplained silence: one retry with both exits (issue #885)", () => {
  test("an empty answer is asked again once, and the second answer is the turn's", async () => {
    const model = new ScriptedSilenceModel([
      { text: "" },
      { text: "Por nada! Bom evento." },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(2);
    expect(lastText(messages)).toBe("Por nada! Bom evento.");
    expect(retries).toEqual([{ outcome: "answered" }]);
  });

  test("the instruction names both exits and travels as a late system message", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Ok!" }]);
    await run(model, { retrySilence: () => true });
    const second = model.seen[1] ?? [];
    const last = second.at(-1);
    expect(last?.getType()).toBe("system");
    const said = contentToText(last?.content ?? "");
    expect(said).toContain(SILENCE_RETRY_MARK);
    expect(said).toContain("skip_reply");
    expect(said).toMatch(/responda/i);
    // Never in a human message: the role is what a customer cannot forge.
    expect(
      second.some(
        (m) =>
          m.getType() === "human" &&
          contentToText(m.content).includes(SILENCE_RETRY_MARK),
      ),
    ).toBe(false);
    // The empty answer it replaces is not in what the retry is sent.
    expect(second.filter((m) => m.getType() === "ai")).toHaveLength(0);
  });

  test("where a late system message is not accepted, it rides in the one system prompt", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Ok!" }]);
    await run(model, { retrySilence: () => true, provider: "google" });
    const second = model.seen[1] ?? [];
    expect(second.filter((m) => m.getType() === "system")).toHaveLength(1);
    expect(second[0]?.getType()).toBe("system");
    expect(contentToText(second[0]?.content ?? "")).toContain(
      SILENCE_RETRY_MARK,
    );
  });

  test("neither the instruction nor the empty answer is persisted in the thread", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Ok!" }]);
    const { messages } = await run(model, { retrySilence: () => true });
    expect(messages.map((m) => m.getType())).toEqual(["human", "ai"]);
    expect(
      messages.some((m) =>
        contentToText(m.content).includes(SILENCE_RETRY_MARK),
      ),
    ).toBe(false);
  });

  test("empty twice: two calls, never a third, and the outcome says so", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "" }]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(2);
    expect(lastText(messages)).toBe("");
    expect(retries).toEqual([{ outcome: "empty" }]);
  });

  test("a retry that declares silence is honored, and the turn ends on it", async () => {
    const model = new ScriptedSilenceModel([
      { text: "" },
      {
        text: "",
        calls: [{ name: SKIP_REPLY_TOOL, args: { reason: "acknowledged" } }],
      },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(retries).toEqual([{ outcome: "skip_reply" }]);
    expect(
      messages.some(
        (m) =>
          m.getType() === "ai" &&
          ((m as AIMessage).tool_calls ?? []).some(
            (c) => c.name === SKIP_REPLY_TOOL,
          ),
      ),
    ).toBe(true);
    // No second retry on the round after the decision.
    expect(model.seen.filter(carriesRetry)).toHaveLength(1);
  });

  test("a retry that calls skip_reply beside another tool is a declared silence", async () => {
    const model = new ScriptedSilenceModel([
      { text: "" },
      {
        text: "",
        calls: [
          { name: SKIP_REPLY_TOOL, args: { reason: "acknowledged" } },
          { name: "set_labels", args: {} },
        ],
      },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(retries).toEqual([{ outcome: "skip_reply" }]);
  });

  test("the silence after tool calls is retried too (the common shape)", async () => {
    const model = new ScriptedSilenceModel([
      { text: "", calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
      { text: "Combinado!" },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(3);
    expect(carriesRetry(model.seen[2])).toBe(true);
    expect(lastText(messages)).toBe("Combinado!");
    expect(retries).toEqual([{ outcome: "answered" }]);
  });

  test("at most once per turn, even when the retry goes back to tools", async () => {
    const model = new ScriptedSilenceModel([
      { text: "" },
      { text: "", calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen).toHaveLength(3);
    expect(model.seen.filter(carriesRetry)).toHaveLength(1);
    expect(retries).toEqual([{ outcome: "tools" }]);
  });

  test("off unless the caller asks for it", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Oi" }]);
    const { retries } = await run(model);
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  test("the caller can refuse it at the moment it would run", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Oi" }]);
    const { retries } = await run(model, { retrySilence: () => false });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  test("a declared silence is not retried", async () => {
    const model = new ScriptedSilenceModel([
      {
        text: "",
        calls: [{ name: SKIP_REPLY_TOOL, args: { reason: "acknowledged" } }],
      },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen.some(carriesRetry)).toBe(false);
    expect(retries).toEqual([]);
  });

  // NOTE: Text written earlier in the turn is recovered, so that turn is not a silence.
  test("a reply written earlier in the turn is not a silence, and is not retried", async () => {
    const model = new ScriptedSilenceModel([
      {
        text: "O evento começa às 21h.",
        calls: [{ name: "set_labels", args: {} }],
      },
      { text: "" },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([]);
  });

  test("a non-empty answer is never retried", async () => {
    const model = new ScriptedSilenceModel([{ text: "Olá!" }]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
  });
  test("a turn with no reply channel is never told to answer", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Oi" }]);
    const { retries } = await run(model, {
      retrySilence: () => true,
      noReplyChannel: true,
    });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  // At the hard limit the model runs without tools, so the instruction's `skip_reply` would be a
  // tool it cannot call.
  test("not at the hard tool limit", async () => {
    const model = new ScriptedSilenceModel([
      { text: "", calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
      { text: "Oi" },
    ]);
    const { retries } = await run(model, {
      retrySilence: () => true,
      maxToolCalls: 1,
    });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([]);
  });

  // The thread is checkpointed per contact-inbox: a thank-you declared silent in an EARLIER turn is
  // in this history and says nothing about this one.
  test("a skip_reply from an earlier turn does not stop this turn's retry", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Claro!" }]);
    const { retries } = await run(model, {
      retrySilence: () => true,
      history: [
        new HumanMessage("obrigado"),
        new AIMessage({
          content: "",
          tool_calls: [
            {
              name: SKIP_REPLY_TOOL,
              args: { reason: "acknowledged" },
              id: "old_skip",
            },
          ],
        }),
        new ToolMessage({ content: "ok", tool_call_id: "old_skip" }),
        new AIMessage(""),
        new HumanMessage("e o horário do show?"),
      ],
    });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([{ outcome: "answered" }]);
  });

  test("without skip_reply granted, the instruction names only the exit that exists", async () => {
    const model = new ScriptedSilenceModel([{ text: "" }, { text: "Oi" }]);
    await run(model, { retrySilence: () => true, tools: [noopTool] });
    const said = contentToText(model.seen[1]?.at(-1)?.content ?? "");
    expect(said).toContain(SILENCE_RETRY_MARK);
    expect(said).not.toContain("skip_reply");
    expect(said).toMatch(/responda/i);
  });

  // A call the provider could not parse runs no tool and ends the turn: the customer is exactly as
  // unanswered, so it is retried like an empty answer.
  test("an answer whose only call was unparseable is retried", async () => {
    const model = new ScriptedSilenceModel([
      { text: "", invalid: true },
      { text: "Oi" },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([{ outcome: "answered" }]);
  });
});

// A model that believes it already answered closes the turn with punctuation (`—`): nothing a
// person can read, so it is the empty answer for the retry and for everything after it.
describe("a final answer of bare punctuation is a silence", () => {
  const NOTE =
    "O curso Horta em Casa tem 5 módulos e 20 aulas, com certificado ao final, e a matrícula está no link que eu deixei acima.";

  test("a `—` is asked again once, and the second answer is the turn's", async () => {
    const model = new ScriptedSilenceModel([
      { text: "—" },
      { text: "Por nada! Bom evento." },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(2);
    expect(lastText(messages)).toBe("Por nada! Bom evento.");
    expect(retries).toEqual([{ outcome: "answered" }]);
  });

  test("punctuation twice ends the turn empty, and the dash is not what the thread keeps", async () => {
    const model = new ScriptedSilenceModel([{ text: "..." }, { text: "—" }]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([{ outcome: "empty" }]);
    expect(lastText(messages)).toBe("");
  });

  test("an emoji alone is an answer, and is not retried", async () => {
    const model = new ScriptedSilenceModel([{ text: "👍" }, { text: "x" }]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
    expect(lastText(messages)).toBe("👍");
  });

  test("with the retry off, a `—` is the empty answer the reply written earlier stands in for", async () => {
    const model = new ScriptedSilenceModel([
      { text: "7 dias.", calls: [{ name: "set_labels", args: {} }] },
      { text: "—" },
    ]);
    const { messages } = await run(model);
    expect(model.seen).toHaveLength(2);
    expect(lastText(messages)).toBe("");
    expect(replyWrittenThisTurn(messages)).toBe("7 dias.");
  });

  test("after a hidden note, the instruction says the earlier text never reached the customer", async () => {
    const model = new ScriptedSilenceModel([
      { text: "", note: NOTE, calls: [{ name: "set_labels", args: {} }] },
      { text: "—" },
      { text: "Aqui está o conteúdo: https://exemplo.com/matricula" },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
    });
    expect(model.seen).toHaveLength(3);
    const said = contentToText(model.seen[2]?.at(-1)?.content ?? "");
    expect(said).toContain(SILENCE_RETRY_MARK);
    expect(said).toContain("não é entregue");
    expect(said).toContain("por inteiro");
    expect(said).toContain("skip_reply");
    expect(retries).toEqual([{ outcome: "answered" }]);
    expect(lastText(messages)).toBe(
      "Aqui está o conteúdo: https://exemplo.com/matricula",
    );
  });

  test("a preamble written before the hidden note does not stop the retry", async () => {
    const model = new ScriptedSilenceModel([
      {
        text: "Vou buscar o conteúdo.",
        calls: [{ name: "set_labels", args: {} }],
      },
      { text: "", note: NOTE, calls: [{ name: "set_labels", args: {} }] },
      { text: "—" },
      { text: "Aqui está o conteúdo." },
    ]);
    const { retries } = await run(model, { retrySilence: () => true });
    expect(model.seen).toHaveLength(4);
    expect(retries).toEqual([{ outcome: "answered" }]);
  });

  test("a turn with no hidden note keeps the ordinary instruction", async () => {
    const model = new ScriptedSilenceModel([{ text: "—" }, { text: "Ok!" }]);
    await run(model, { retrySilence: () => true });
    const said = contentToText(model.seen[1]?.at(-1)?.content ?? "");
    expect(said).toContain(SILENCE_RETRY_MARK);
    expect(said).not.toContain("não é entregue");
  });
});

describe("a bare-punctuation answer under the factual-grounding review", () => {
  function reviewed(
    steps: ConstructorParameters<typeof ScriptedSilenceModel>[0],
    note: string | null,
  ) {
    const model = new ScriptedSilenceModel(steps);
    const seenReplies: string[] = [];
    const revised: string[] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "test-model" },
      model: model as unknown as BaseChatModel,
      systemPrompt: "PROMPT",
      checkpointer: new MemorySaver(),
      tools: [noopTool, realSkipTool()],
      recoversReply: () => true,
      onReplyRevised: (text) => revised.push(text),
      reviewReply: async (_turn, reply) => {
        seenReplies.push(reply);
        return seenReplies.length === 1 && note
          ? { instruction: note, feedback: "" }
          : null;
      },
    });
    return { model, seenReplies, revised, graph };
  }

  test("after a reply written beside a call, the review reads that reply and not the dash", async () => {
    const { seenReplies, graph } = reviewed(
      [
        { text: "7 dias.", calls: [{ name: "set_labels", args: {} }] },
        { text: "—" },
      ],
      null,
    );
    await graph.invoke(
      { messages: [new HumanMessage("qual o prazo?")] },
      { configurable: { thread_id: "t-1788-review" } },
    );
    expect(seenReplies).toEqual(["7 dias."]);
  });

  test("the draft a revise takes out is the reply the recovery chose, not a later dash", async () => {
    const { graph } = reviewed(
      [
        { text: "Abre às 16h.", calls: [{ name: "set_labels", args: {} }] },
        { text: "—", calls: [{ name: "set_labels", args: {} }] },
        { text: "" },
        { text: "Abre às 18h." },
      ],
      "o horário não consta na fonte",
    );
    const out = await graph.invoke(
      { messages: [new HumanMessage("que horas abre?")] },
      { configurable: { thread_id: "t-1788-draft" } },
    );
    const said = (out.messages as BaseMessage[]).map((m) =>
      contentToText(m.content),
    );
    expect(said.some((t) => t.includes("16h"))).toBe(false);
    expect(lastText(out.messages as BaseMessage[])).toBe("Abre às 18h.");
  });

  test("a rewrite that comes back as a dash ends the turn empty", async () => {
    const { graph, revised } = reviewed(
      [{ text: "São 30 dias." }, { text: "—" }],
      "o prazo não consta na fonte",
    );
    const out = await graph.invoke(
      { messages: [new HumanMessage("qual o prazo?")] },
      { configurable: { thread_id: "t-1788-rewrite" } },
    );
    expect(lastText(out.messages as BaseMessage[])).toBe("");
    // An empty rewrite is what makes the caller send its Output template instead.
    expect(revised).toEqual([""]);
  });
});

// A reply carrying a JSON object (`{"` anywhere, closed or cut) is never delivered: it is a call the
// model wrote out instead of making (the issue's `handoff_to_human` arguments), or data no customer
// should read. The turn is asked once more, under the silence retry's one-per-turn budget, and a
// second JSON answer ends the turn empty. `limits.allowJsonReply` turns the block off.
describe("a reply carrying JSON (issue #1833)", () => {
  const handoffTool = tool(async () => "transferido", {
    name: "handoff_to_human",
    description: "handoff",
    schema: z.object({ customerMessage: z.string(), reason: z.string() }),
  });
  const ARGS = JSON.stringify({
    customerMessage: "Vou te passar para a recepção.",
    reason: "pedido de remarcação",
  });
  const tools = [noopTool, realSkipTool(), handoffTool];
  const carriesJsonRetry = (round: BaseMessage[] | undefined) =>
    (round ?? []).some((m) =>
      contentToText(m.content).includes(JSON_REPLY_RETRY_MARK),
    );

  test("a tool's arguments as the reply are asked again, and the call the retry makes is the turn's", async () => {
    const model = new ScriptedSilenceModel([
      { text: ARGS },
      {
        text: "",
        calls: [
          {
            name: "handoff_to_human",
            args: JSON.parse(ARGS) as Record<string, string>,
          },
        ],
      },
      { text: "Vou te passar para a recepção." },
    ]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(retries).toEqual([{ outcome: "tools" }]);
    expect(heldBack()).toBe(1);
    const asked = model.seen[1] ?? [];
    expect(asked.at(-1)?.getType()).toBe("system");
    expect(contentToText(asked.at(-1)?.content ?? "")).toContain(
      JSON_REPLY_RETRY_MARK,
    );
    expect(model.seen.filter(carriesJsonRetry)).toHaveLength(1);
    // Neither the JSON nor the instruction is in the thread.
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
    expect(lastText(messages)).toBe("Vou te passar para a recepção.");
  });

  for (const [shape, text] of [
    ["inside a code fence", `\`\`\`json\n${ARGS}\n\`\`\``],
    ["in the middle of a sentence", `Vou te transferir: ${ARGS} Até já!`],
    ["cut before it closes", '{"customerMessage": "Vou te passar para a rec'],
    [
      "with a key the tool does not declare",
      '{"customerMessage": "Já te passo", "reason": "x", "urgente": true}',
    ],
    [
      "with no key any tool declares",
      'Seu pedido: {"pedido": 123, "status": "ok"}',
    ],
  ] as const)
    test(`${shape}, it is held back and asked again`, async () => {
      const model = new ScriptedSilenceModel([
        { text },
        { text: "Claro, já te passo para a recepção." },
      ]);
      const { retries, heldBack, messages } = await run(model, {
        retrySilence: () => true,
        tools,
      });
      expect(retries).toEqual([{ outcome: "answered" }]);
      expect(heldBack()).toBe(1);
      expect(lastText(messages)).toBe("Claro, já te passo para a recepção.");
    });

  test("written again, the turn ends empty and nothing of it is delivered", async () => {
    const model = new ScriptedSilenceModel([{ text: ARGS }, { text: ARGS }]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([{ outcome: "empty" }]);
    expect(heldBack()).toBe(2);
    expect(lastText(messages)).toBe("");
  });

  test("with no retry to ask (a follow-up, the playground), it is still never delivered", async () => {
    const model = new ScriptedSilenceModel([{ text: ARGS }]);
    const { retries, heldBack, messages } = await run(model, { tools });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
    // Reported all the same: this is the case where nothing recovered the turn.
    expect(heldBack()).toBe(1);
    expect(lastText(messages)).toBe("");
  });

  test("an agent that allows JSON replies gets them delivered, with no retry", async () => {
    const reply = 'Seu pedido: {"pedido": 123, "status": "ok"}';
    const model = new ScriptedSilenceModel([{ text: reply }]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
      allowJsonReply: true,
    });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
    expect(heldBack()).toBe(0);
    expect(lastText(messages)).toBe(reply);
  });

  test("JSON written beside an earlier call is not recovered, is reported once and leaves the thread", async () => {
    const model = new ScriptedSilenceModel([
      { text: ARGS, calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
      { text: "" },
    ]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    // Nothing stands in for the empty answer, so it is the unexplained silence, asked once more.
    expect(model.seen).toHaveLength(3);
    expect(retries).toEqual([{ outcome: "empty" }]);
    expect(heldBack()).toBe(1);
    // It was never sent, so the next turn must not read it as said: the call stays, the text goes.
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
    expect(
      messages.some((m) =>
        ((m as AIMessage).tool_calls ?? []).some(
          (c) => c.name === "set_labels",
        ),
      ),
    ).toBe(true);
  });

  test("JSON beside an earlier call is reported even when the silence retry then answers", async () => {
    const model = new ScriptedSilenceModel([
      { text: ARGS, calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
      { text: "Pronto, já anotei." },
    ]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(retries).toEqual([{ outcome: "answered" }]);
    expect(heldBack()).toBe(1);
    expect(lastText(messages)).toBe("Pronto, já anotei.");
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
  });

  // A held draft was the latest thing written: taking its text out must not uncover an older draft
  // for the runtime to deliver unseen by any review.
  test("a held JSON draft keeps an older draft from being recovered in its place", async () => {
    const model = new ScriptedSilenceModel([
      { text: "Vou verificar.", calls: [{ name: "set_labels", args: {} }] },
      { text: ARGS, calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
    ]);
    const { heldBack, messages } = await run(model, { tools });
    expect(heldBack()).toBe(1);
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  test("a cut object beside a call is held, not skipped as filler for an older draft", async () => {
    const model = new ScriptedSilenceModel([
      { text: "Vou verificar.", calls: [{ name: "set_labels", args: {} }] },
      { text: '{"', calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
    ]);
    const { heldBack, messages } = await run(model, { tools });
    expect(heldBack()).toBe(1);
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  // A text block of another type is still text to the delivery, so it goes with the rest.
  test("JSON in a text block of another type is held back and never delivered", async () => {
    const model = {
      async invoke() {
        return new AIMessage({
          content: [{ type: "output_text", text: ARGS }] as never,
        });
      },
      bindTools(_t: unknown) {
        return { invoke: async () => this.invoke() };
      },
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools },
    );
    expect(heldBack()).toBe(1);
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
  });

  // A note the provider hid after the text was the latest thing written, so the text before it
  // was never a reply to recover, and holding it back would report what was never on its way.
  test("JSON before a hidden note beside a call is no hold-back", async () => {
    let n = 0;
    const step = () =>
      ++n === 1
        ? new AIMessage({
            content: [
              { type: "text", text: ARGS },
              { type: "thinking", thinking: "vou marcar", signature: "sig" },
            ] as never,
            response_metadata: { model_provider: "anthropic" },
            tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
          })
        : new AIMessage("");
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack } = await run(model as unknown as ScriptedSilenceModel, {
      tools,
    });
    expect(n).toBe(2);
    expect(heldBack()).toBe(0);
  });

  // With no tools bound, a call a provider returns anyway ends the turn, so the text beside it is
  // the final answer and is held like one.
  test("JSON beside a call on an agent with no tools is held back, the call's block with it", async () => {
    const step = () =>
      new AIMessage({
        content: [
          { type: "text", text: ARGS },
          { type: "tool_use", id: "c1", name: "set_labels", input: {} },
        ] as never,
        tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
    // An unanswered call is refused by the provider on the next turn, so no copy of it stays.
    const last = messages.at(-1) as AIMessage;
    expect(last.tool_calls ?? []).toEqual([]);
    expect(
      Array.isArray(last.content) &&
        last.content.some((b) => (b as { type?: unknown }).type === "tool_use"),
    ).toBe(false);
  });

  // `@langchain/openai` replays the raw `tool_calls` from `additional_kwargs` when the message's own
  // list is empty, so that copy of the unanswered call goes too.
  test("JSON beside a call on an agent with no tools loses the OpenAI copies of the call", async () => {
    const raw = {
      id: "c1",
      type: "function" as const,
      function: { name: "set_labels", arguments: "{}" },
    };
    const step = () =>
      new AIMessage({
        content: ARGS,
        additional_kwargs: { tool_calls: [raw], refusal: null },
        response_metadata: {
          output: [
            {
              type: "function_call",
              call_id: "c1",
              name: "set_labels",
              arguments: "{}",
            },
          ],
        },
        tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    const last = messages.at(-1) as AIMessage;
    expect(last.tool_calls ?? []).toEqual([]);
    expect(last.additional_kwargs.tool_calls).toBeUndefined();
    expect(last.additional_kwargs.refusal).toBeNull();
    expect(last.response_metadata.output).toEqual([]);
  });

  // A call may come without an id, and it never ran either, so it goes as well.
  test("JSON beside a call without an id on an agent with no tools loses the call", async () => {
    const step = () =>
      new AIMessage({
        content: ARGS,
        additional_kwargs: {
          tool_calls: [
            {
              type: "function" as const,
              function: { name: "set_labels", arguments: "{}" },
            } as never,
          ],
        },
        tool_calls: [{ name: "set_labels", args: {} }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    const last = messages.at(-1) as AIMessage;
    expect(last.tool_calls ?? []).toEqual([]);
    expect(last.additional_kwargs.tool_calls).toBeUndefined();
  });

  // Anthropic's standard content wraps an id-less call in a `non_standard` block, and a call chunk
  // is sent as a `tool_use` too: neither stays on a reply whose calls never ran.
  test("JSON beside a call on an agent with no tools loses the wrapped and chunked call blocks", async () => {
    const step = () =>
      new AIMessage({
        content: [
          { type: "text", text: ARGS },
          {
            type: "non_standard",
            value: { type: "tool_use", name: "set_labels", input: {} },
          },
          { type: "tool_call_chunk", name: "set_labels", args: "{}" },
          {
            type: "non_standard",
            value: { type: "redacted_thinking", data: "x" },
          },
        ] as never,
        tool_calls: [{ name: "set_labels", args: {} }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    const last = messages.at(-1) as AIMessage;
    expect(last.content).toEqual([
      { type: "non_standard", value: { type: "redacted_thinking", data: "x" } },
    ]);
  });

  // A streamed Anthropic call carries its arguments in `input_json_delta` blocks, raw or wrapped in
  // `non_standard`, and the standard content can drop the call's index while the delta keeps it: with
  // no call left, no delta stays.
  test("JSON beside a streamed call on an agent with no tools loses the call's argument deltas", async () => {
    const step = () =>
      new AIMessage({
        content: [
          { type: "text", text: ARGS, index: 0 },
          { type: "tool_call", id: "c1", name: "set_labels", args: {} },
          { type: "input_json_delta", input: "{}", index: 1 },
          {
            type: "non_standard",
            value: { type: "input_json_delta", input: "{}", index: 1 },
          },
          {
            type: "non_standard",
            value: { type: "redacted_thinking", data: "x" },
          },
        ] as never,
        tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    const last = messages.at(-1) as AIMessage;
    expect(last.content).toEqual([
      { type: "non_standard", value: { type: "redacted_thinking", data: "x" } },
    ]);
  });

  // LangChain's standard content (`LC_OUTPUT_VERSION=v1`) carries the call as a `tool_call` block,
  // from which the message's `tool_calls` is rebuilt, so the block goes too.
  test("JSON beside a call on an agent with no tools loses the standard call block", async () => {
    const step = () =>
      new AIMessage({
        content: [
          { type: "text", text: ARGS },
          { type: "tool_call", id: "c1", name: "set_labels", args: {} },
        ] as never,
        response_metadata: { output_version: "v1" },
        tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
      });
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools: [] },
    );
    expect(heldBack()).toBe(1);
    const last = messages.at(-1) as AIMessage;
    expect(last.response_metadata.output_version).toBe("v1");
    const rebuilt = new AIMessage({
      content: last.content,
      additional_kwargs: last.additional_kwargs,
      response_metadata: last.response_metadata,
    });
    expect(last.tool_calls ?? []).toEqual([]);
    expect(rebuilt.tool_calls ?? []).toEqual([]);
    expect(
      Array.isArray(last.content) &&
        last.content.some(
          (b) => (b as { type?: unknown }).type === "tool_call",
        ),
    ).toBe(false);
  });

  test("a cut object split across text blocks, with a block that carries no text between, is held", async () => {
    let n = 0;
    const step = () => {
      n++;
      if (n === 1)
        return new AIMessage({
          content: "Vou verificar.",
          tool_calls: [{ name: "set_labels", args: {}, id: "c0" }],
        });
      if (n === 2)
        return new AIMessage({
          content: [
            { type: "text", text: "{" },
            { type: "tool_use", id: "c1", name: "set_labels", input: {} },
            { type: "text", text: '"' },
          ] as never,
          tool_calls: [{ name: "set_labels", args: {}, id: "c1" }],
        });
      return new AIMessage("");
    };
    const model = {
      invoke: async () => step(),
      bindTools: (_t: unknown) => ({ invoke: async () => step() }),
    };
    const { heldBack, messages } = await run(
      model as unknown as ScriptedSilenceModel,
      { tools },
    );
    expect(heldBack()).toBe(1);
    expect(replyWrittenThisTurn(messages)).toBe("");
  });

  test("the silence retry is not shown the JSON draft it holds back", async () => {
    const model = new ScriptedSilenceModel([
      { text: ARGS, calls: [{ name: "set_labels", args: {} }] },
      { text: "" },
      { text: "Pronto, já anotei." },
    ]);
    await run(model, { retrySilence: () => true, tools });
    expect(model.seen).toHaveLength(3);
    expect(
      (model.seen[2] ?? []).some((m) =>
        contentToText(m.content).includes(ARGS),
      ),
    ).toBe(false);
    expect(
      (model.seen[2] ?? []).some((m) =>
        ((m as AIMessage).tool_calls ?? []).some(
          (c) => c.name === "set_labels",
        ),
      ),
    ).toBe(true);
  });

  // Text beside a call is only a reply when nothing comes after it: superseded by a final answer,
  // it was never on its way out, so nothing is reported.
  test("JSON beside a call followed by a final answer is no hold-back", async () => {
    const model = new ScriptedSilenceModel([
      { text: ARGS, calls: [{ name: "set_labels", args: {} }] },
      { text: "Pronto, já anotei." },
    ]);
    const { heldBack, messages } = await run(model, { tools });
    expect(heldBack()).toBe(0);
    expect(lastText(messages)).toBe("Pronto, já anotei.");
  });

  test("the recovery reads JSON beside a call as no reply, unless JSON is allowed", () => {
    const thread = [
      new HumanMessage("Oi"),
      new AIMessage({
        content: ARGS,
        tool_calls: [{ id: "c1", name: "set_labels", args: {} }],
      }),
      new ToolMessage({ content: "ok", tool_call_id: "c1" }),
      new AIMessage(""),
    ];
    expect(replyWrittenThisTurn(thread, { blockJson: true })).toBe("");
    expect(replyWrittenThisTurn(thread)).toBe("");
    expect(replyWrittenThisTurn(thread, { blockJson: false })).toBe(ARGS);
  });

  test("a cut object with no retry to ask is reported, not passed off as filler", async () => {
    const model = new ScriptedSilenceModel([{ text: '{"' }]);
    const { retries, heldBack, messages } = await run(model, { tools });
    expect(retries).toEqual([]);
    expect(heldBack()).toBe(1);
    expect(lastText(messages)).toBe("");
  });

  test("what counts as JSON in a reply", () => {
    for (const yes of [
      ARGS,
      '{"',
      '{ "a": 1 }',
      '{\n  "customerMessage": "x"\n}',
      `Texto antes ${ARGS}`,
      '[{"reason": "x"}]',
    ])
      expect([yes, writesJson(yes)]).toEqual([yes, true]);
    for (const no of [
      "Olá! Como posso ajudar?",
      "{}",
      "{não é json}",
      "Oi {{nome_contato}}, tudo bem?",
      "Use as chaves { e } no campo.",
      '"citação" entre aspas',
    ])
      expect([no, writesJson(no)]).toEqual([no, false]);
  });
});
