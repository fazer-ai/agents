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
  replyWrittenThisTurn,
  SILENCE_RETRY_MARK,
  type SilenceRetryInfo,
  TOOL_ARGUMENTS_RETRY_MARK,
} from "@/graph/graph";
import { contentToText } from "@/graph/message-text";
import { SKIP_REPLY_TOOL, toolArgumentsWritten } from "@/graph/silence";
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
  } = {},
) {
  const retries: SilenceRetryInfo[] = [];
  const heldBack: Array<{ tool: string | null }> = [];
  const checkpointer = new MemorySaver();
  const graph = buildAgentGraph({
    primary: { provider: opts.provider ?? "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "PROMPT",
    checkpointer,
    tools: opts.tools ?? [noopTool, realSkipTool()],
    retrySilence: opts.retrySilence,
    onSilenceRetry: (info) => retries.push(info),
    onToolArgumentsHeldBack: (info) => heldBack.push(info),
    noReplyChannel: opts.noReplyChannel,
    maxToolCalls: opts.maxToolCalls,
  });
  const thread = opts.thread ?? "t-885";
  const out = await graph.invoke(
    { messages: opts.history ?? [new HumanMessage("Muito obrigada!")] },
    { configurable: { thread_id: thread } },
  );
  return { out, retries, heldBack, messages: out.messages as BaseMessage[] };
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
        return seenReplies.length === 1 ? note : null;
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

// A final answer that is exactly a granted tool's argument object (`{"customerMessage": …, "reason":
// …}`) is a call the model wrote out instead of making. The customer cannot use it, so it is never
// delivered: the turn is asked once more, under the silence retry's one-per-turn budget, to call the
// tool or write the reply, and arguments written out again end the turn empty.
describe("a tool's arguments written as the reply (issue #1833)", () => {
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
  const carriesArgumentsRetry = (round: BaseMessage[] | undefined) =>
    (round ?? []).some((m) =>
      contentToText(m.content).includes(TOOL_ARGUMENTS_RETRY_MARK),
    );

  test("is asked again with its own instruction, and the call the retry makes is the turn's", async () => {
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
    expect(heldBack).toEqual([{ tool: "handoff_to_human" }]);
    const asked = model.seen[1] ?? [];
    const late = contentToText(asked.at(-1)?.content ?? "");
    expect(asked.at(-1)?.getType()).toBe("system");
    expect(late).toContain(TOOL_ARGUMENTS_RETRY_MARK);
    expect(late).toContain("`handoff_to_human`");
    expect(model.seen.filter(carriesArgumentsRetry)).toHaveLength(1);
    // Neither the written-out call nor the instruction is in the thread.
    expect(messages.some((m) => contentToText(m.content).includes(ARGS))).toBe(
      false,
    );
    expect(lastText(messages)).toBe("Vou te passar para a recepção.");
  });

  test("inside a code fence it is the same answer", async () => {
    const model = new ScriptedSilenceModel([
      { text: `\`\`\`json\n${ARGS}\n\`\`\`` },
      { text: "Claro, já te passo para a recepção." },
    ]);
    const { retries, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(retries).toEqual([{ outcome: "answered" }]);
    expect(lastText(messages)).toBe("Claro, já te passo para a recepção.");
  });

  test("written out again, the turn ends empty and nothing of it is delivered", async () => {
    const model = new ScriptedSilenceModel([{ text: ARGS }, { text: ARGS }]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(model.seen).toHaveLength(2);
    expect(retries).toEqual([{ outcome: "empty" }]);
    expect(heldBack).toEqual([
      { tool: "handoff_to_human" },
      { tool: "handoff_to_human" },
    ]);
    expect(lastText(messages)).toBe("");
  });

  test("with no retry to ask (a follow-up, the playground), it is still never delivered", async () => {
    const model = new ScriptedSilenceModel([{ text: ARGS }]);
    const { retries, heldBack, messages } = await run(model, { tools });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
    // Reported all the same: this is the case where nothing recovered the turn.
    expect(heldBack).toEqual([{ tool: "handoff_to_human" }]);
    expect(lastText(messages)).toBe("");
  });

  test("a JSON reply with a key no granted tool declares is an ordinary reply", async () => {
    const reply = JSON.stringify({ customerMessage: "Oi", horario: "10h" });
    const model = new ScriptedSilenceModel([{ text: reply }]);
    const { retries, heldBack, messages } = await run(model, {
      retrySilence: () => true,
      tools,
    });
    expect(model.seen).toHaveLength(1);
    expect(retries).toEqual([]);
    expect(heldBack).toEqual([]);
    expect(lastText(messages)).toBe(reply);
  });

  test("what counts as a tool's arguments written out", () => {
    const declared = new Map<string, ReadonlySet<string>>([
      ["handoff_to_human", new Set(["customerMessage", "reason"])],
      ["private_note", new Set(["reason", "note"])],
    ]);
    const of = (text: string) => toolArgumentsWritten(text, declared);
    expect(of(ARGS)).toEqual(["handoff_to_human"]);
    expect(of(`  \`\`\`\n${ARGS}\n\`\`\`  `)).toEqual(["handoff_to_human"]);
    for (const tag of ["js", "javascript", "JSON", "json5"])
      expect(of(`\`\`\`${tag}\n${ARGS}\n\`\`\``)).toEqual(["handoff_to_human"]);
    expect(of('{"reason": "x"}')).toEqual(["handoff_to_human", "private_note"]);
    expect(of("{}")).toEqual([]);
    expect(of('[{"reason": "x"}]')).toEqual([]);
    expect(of('{"reason": "x", "extra": 1}')).toEqual([]);
    expect(of(`Segue: ${ARGS}`)).toEqual([]);
    expect(of("{não é json}")).toEqual([]);
    expect(of("Olá! Como posso ajudar?")).toEqual([]);
  });
});
