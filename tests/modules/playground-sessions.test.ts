import { describe, expect, test } from "bun:test";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { DATA_FENCE } from "@/graph/nudge";
import { FOLLOWUP_SKIP_SENTINEL } from "@/graph/silence";
import {
  applyTurnNotes,
  rebuildPlaygroundTurns,
} from "@/modules/playground/sessions";
import type { LoadedTurnNote } from "@/modules/playground/turn-notes";

// Pure reconstruction of a checkpointer message list into display turns. No DB / no checkpointer.

describe("rebuildPlaygroundTurns", () => {
  test("rebuilds user + assistant turns in order", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage("Olá!"),
      new HumanMessage("tudo bem?"),
      new AIMessage("Tudo!"),
    ]);
    expect(turns.map((x) => [x.role, x.text])).toEqual([
      ["user", "oi"],
      ["assistant", "Olá!"],
      ["user", "tudo bem?"],
      ["assistant", "Tudo!"],
    ]);
  });

  // NOTE: the live response sanitizes, but the CHECKPOINTER holds the model's raw turn, so the
  // reopened session has to sanitize too or it shows the operator the token again.
  test("a reloaded session renders a sentinel-carrying reply as written", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage(`${FOLLOWUP_SKIP_SENTINEL} Claro, posso ajudar.`),
    ]);
    expect(turns.map((x) => [x.role, x.text])).toEqual([
      ["user", "oi"],
      // NOTE: a reload shows what the model actually wrote. Only a turn that reduces ENTIRELY to
      // the token is silence; editing the token out of a real answer is the prohibited data loss.
      ["assistant", `${FOLLOWUP_SKIP_SENTINEL} Claro, posso ajudar.`],
    ]);
  });

  // A turn that reduces to the token was a SILENT turn, so it renders no assistant bubble at all —
  // and, in particular, does not borrow the previous exchange's answer to fill the gap.
  test("a sentinel-only turn renders no assistant bubble", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage("Olá!"),
      new HumanMessage("e agora?"),
      new AIMessage(FOLLOWUP_SKIP_SENTINEL),
    ]);
    expect(turns.map((x) => [x.role, x.text])).toEqual([
      ["user", "oi"],
      ["assistant", "Olá!"],
      ["user", "e agora?"],
    ]);
  });

  // NOTE: a silent follow-up ends with an EMPTY ai message after the tool result, and an earlier
  // tool-calling ai message in the same slice can carry text. Scanning past the empty one would show
  // on reopen a follow-up the live run reported silent.
  test("a turn ending in an empty ai message renders as silence, not as its earlier text", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage("deixa eu ver aqui"),
      new ToolMessage({
        content: "Produce no message now.",
        tool_call_id: "c1",
        name: "skip_reply",
      }),
      new AIMessage(""),
    ]);
    expect(turns.map((x) => [x.role, x.text])).toEqual([["user", "oi"]]);
  });

  test("unwraps an audio message and flags it", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("<mensagem-de-audio>quero agendar</mensagem-de-audio>"),
      new AIMessage("Claro!"),
    ]);
    expect(turns[0]).toMatchObject({
      role: "user",
      text: "quero agendar",
      audio: true,
    });
    expect(turns[1]).toMatchObject({ role: "assistant", text: "Claro!" });
  });

  // NOTE: the two rules are not interchangeable. A follow-up's reply goes out through
  // `proactiveReply`, which strips a stray token from a real answer, so rebuilding it with the
  // reactive rule shows a different reply from the one the operator was given, token included.
  test("a reopened follow-up is sanitized by the rule that produced it", () => {
    const reply = `${FOLLOWUP_SKIP_SENTINEL} Ainda precisa de algo?`;
    // The legacy shape (a SystemMessage nudge)...
    const legacy = rebuildPlaygroundTurns([
      new SystemMessage("nudge…"),
      new AIMessage(reply),
    ]);
    expect(legacy[0]).toMatchObject({
      role: "assistant",
      text: "Ainda precisa de algo?",
      followup: true,
    });
    // ...and the current one, a human turn carrying the nudge fence.
    const fenced = rebuildPlaygroundTurns([
      new HumanMessage(`um evento aconteceu ${DATA_FENCE} dados`),
      new AIMessage(reply),
    ]);
    expect(fenced[0]).toMatchObject({
      role: "assistant",
      text: "Ainda precisa de algo?",
      followup: true,
    });
  });

  test("a system nudge yields a follow-up reply; a silent one is skipped", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage("Olá!"),
      new SystemMessage("nudge…"),
      new AIMessage("Ainda precisa de algo?"),
    ]);
    expect(turns).toHaveLength(3);
    expect(turns[2]).toMatchObject({
      role: "assistant",
      text: "Ainda precisa de algo?",
      followup: true,
    });

    const silent = rebuildPlaygroundTurns([
      new HumanMessage("oi"),
      new AIMessage("Olá!"),
      new SystemMessage("nudge…"),
    ]);
    expect(silent).toHaveLength(2);
  });

  test("exposes the message id of each turn (for joining persisted media)", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage({ content: "oi", id: "h1" }),
      new AIMessage({ content: "Olá!", id: "a1" }),
    ]);
    expect(turns[0]?.messageId).toBe("h1");
    expect(turns[1]?.messageId).toBe("a1");
  });

  test("a tool-calling turn carries its trace on the assistant turn, not the user turn", () => {
    const turns = rebuildPlaygroundTurns([
      new HumanMessage("horário?"),
      new AIMessage({
        content: "",
        tool_calls: [{ name: "search_knowledge", args: {}, id: "c1" }],
      }),
      new ToolMessage({
        content: "abre 9h",
        tool_call_id: "c1",
        name: "search_knowledge",
      }),
      new AIMessage("Abre às 9h."),
    ]);
    expect(turns[0]).toMatchObject({ role: "user", text: "horário?" });
    expect(turns[0]?.trace).toHaveLength(0);
    expect(turns[1]?.role).toBe("assistant");
    expect((turns[1]?.trace.length ?? 0) > 0).toBe(true);
  });
});

// The transcript and the agent's memory are two stores, and this is the fold. Tabled
// rather than exercised through a turn, because placement is the decision and a DB-backed test
// would only prove the wiring.
describe("applyTurnNotes", () => {
  const note = (over: Partial<LoadedTurnNote> = {}): LoadedTurnNote => ({
    messageId: null,
    anchorMessageId: null,
    userMessageId: null,
    userText: null,
    reply: "",
    guardrails: [],
    createdAt: new Date(),
    ...over,
  });
  const turn = (
    role: "user" | "assistant",
    text: string,
    messageId?: string,
  ) => ({
    role,
    text,
    ...(messageId ? { messageId } : {}),
    trace: [],
    sources: [],
  });
  const shape = (ts: ReturnType<typeof applyTurnNotes>) =>
    ts.map((t) => `${t.role}:${t.text}`);

  test("no notes leaves the turns untouched", () => {
    const ts = [turn("user", "oi"), turn("assistant", "olá", "a1")];
    expect(applyTurnNotes(ts, [])).toEqual(ts);
  });

  test("a note with a message id replaces that reply and carries its verdict", () => {
    const out = applyTurnNotes(
      [turn("user", "oi"), turn("assistant", "cru", "a1")],
      [
        note({
          messageId: "a1",
          reply: "TEMPLATE",
          guardrails: [
            { type: "guardrail", direction: "output", outcome: "replaced" },
          ],
        }),
      ],
    );
    expect(shape(out)).toEqual(["user:oi", "assistant:TEMPLATE"]);
    expect(out[1]?.trace).toHaveLength(1);
  });

  // An empty reply is rebuilt only so a note can annotate it where it happened.
  test("an empty reply no note claims is dropped, with or without other notes", () => {
    const empty = { ...turn("assistant", "", "a1"), emptyReply: true as const };
    expect(shape(applyTurnNotes([turn("user", "oi"), empty], []))).toEqual([
      "user:oi",
    ]);
    expect(
      shape(
        applyTurnNotes(
          [turn("user", "oi"), empty, turn("user", "outra")],
          [note({ messageId: "zz", userMessageId: "u9", reply: "X" })],
        ),
      ),
    ).toEqual(["user:oi", "user:outra", "assistant:X"]);
  });

  // The bug it catches: an observer's turn ends without text, so a reopened session showed the
  // operator's message and no sign of the tools that ran.
  test("an empty reply that called a tool keeps its trace, a silent follow-up does not", () => {
    const acted = {
      ...turn("assistant", "", "a1"),
      emptyReply: true as const,
      trace: [
        {
          type: "tool_call" as const,
          id: "c1",
          name: "private_note",
          args: {},
        },
      ],
    };
    for (const notes of [[], [note({ messageId: "zz", reply: "X" })]]) {
      const out = applyTurnNotes([turn("user", "oi"), acted], notes);
      expect(out[1]).toMatchObject({ text: "", trace: acted.trace });
      expect(out[1]).not.toHaveProperty("emptyReply");
      expect(
        applyTurnNotes([{ ...acted, followup: true }], notes),
      ).toHaveLength(notes.length);
    }
  });

  test("a note on an empty reply annotates it in place, keeping its trace", () => {
    const empty = {
      ...turn("assistant", "", "a1"),
      emptyReply: true as const,
      turnId: "u1",
      trace: [{ type: "tool_call" as const, id: "c1", name: "calc", args: {} }],
    };
    const out = applyTurnNotes(
      [turn("user", "oi"), empty, turn("user", "depois")],
      [
        note({
          messageId: "a1",
          reply: "",
          guardrails: [
            { type: "guardrail", direction: "output", outcome: "suppressed" },
          ],
        }),
      ],
    );
    expect(shape(out)).toEqual(["user:oi", "assistant:", "user:depois"]);
    expect(out[1]?.suppressed).toBe(true);
    expect(out[1]?.turnId).toBe("u1");
    expect(out[1]?.trace.map((e) => e.type)).toEqual([
      "tool_call",
      "guardrail",
    ]);
    expect("emptyReply" in (out[1] ?? {})).toBe(false);
  });

  // The blocked turn is not in the thread at all, so placement is the whole job.
  test("a thread-less note lands right after its anchor", () => {
    const out = applyTurnNotes(
      [
        turn("user", "primeira"),
        turn("assistant", "resposta", "a1"),
        turn("user", "segunda"),
        turn("assistant", "outra", "a2"),
      ],
      [note({ anchorMessageId: "a1", userText: "bloqueada", reply: "T" })],
    );
    expect(shape(out)).toEqual([
      "user:primeira",
      "assistant:resposta",
      "user:bloqueada",
      "assistant:T",
      "user:segunda",
      "assistant:outra",
    ]);
  });

  test("a null anchor means the thread was empty, so it goes first", () => {
    const out = applyTurnNotes(
      [turn("user", "depois"), turn("assistant", "r", "a1")],
      [note({ anchorMessageId: null, userText: "bloqueada", reply: "T" })],
    );
    expect(shape(out).slice(0, 2)).toEqual(["user:bloqueada", "assistant:T"]);
  });

  // NOTE: an anchor that does not resolve still renders rather than dropping the turn. The blocked
  // turn goes through the SAME renderer as every other one, so the audio marker is unwrapped and
  // the media id survives instead of "<mensagem-de-audio>…" showing as plain user text.
  test("a blocked audio turn is unwrapped and keeps its message id", () => {
    const out = applyTurnNotes(
      [],
      [
        note({
          anchorMessageId: null,
          userMessageId: "h1",
          userText: "<mensagem-de-audio>bom dia</mensagem-de-audio>",
          reply: "T",
        }),
      ],
    );
    expect(out[0]).toMatchObject({
      role: "user",
      text: "bom dia",
      audio: true,
      messageId: "h1",
    });
    expect(out[0]?.text).not.toContain("mensagem-de-audio");
  });

  // Direction is position: the input screening ran before the graph and the output one after.
  test("an input verdict is restored ahead of the graph's own entries", () => {
    const withTrace = {
      ...turn("assistant", "cru", "a1"),
      trace: [
        { type: "tool_call" as const, id: "c1", name: "calculator", args: {} },
      ],
    };
    const out = applyTurnNotes(
      [turn("user", "oi"), withTrace],
      [
        note({
          messageId: "a1",
          reply: "T",
          guardrails: [
            { type: "guardrail", direction: "input", outcome: "clean" },
            { type: "guardrail", direction: "output", outcome: "replaced" },
          ],
        }),
      ],
    );
    expect(out[1]?.trace.map((e) => e.type)).toEqual([
      "guardrail",
      "tool_call",
      "guardrail",
    ]);
  });

  // "Nothing was sent" and "the agent chose silence" are different statements, and the reload has
  // to keep them apart the way the live turn does.
  test("a suppressed follow-up is flagged so the reload can say why", () => {
    const out = applyTurnNotes(
      [{ ...turn("assistant", "escrita", "a1"), followup: true }],
      [
        note({
          messageId: "a1",
          reply: "",
          guardrails: [
            { type: "guardrail", direction: "output", outcome: "suppressed" },
          ],
        }),
      ],
    );
    expect(out[0]?.suppressed).toBe(true);
  });

  // A `silent` input action leaves no reply, and the renderer drops an empty AI message by design.
  // Without a turn to carry it the verdict lands on the user turn, whose trace the client discards,
  // so the operator gets a bare message and no sign that anything blocked it.
  test("a blocked turn with no reply still leaves a visible, explained turn", () => {
    const out = applyTurnNotes(
      [],
      [
        note({
          anchorMessageId: null,
          userText: "fale do concorrente",
          reply: "",
          guardrails: [
            { type: "guardrail", direction: "input", outcome: "suppressed" },
          ],
        }),
      ],
    );
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ role: "assistant", suppressed: true });
    expect(out[1]?.trace).toHaveLength(1);
  });

  // NOTE: the agent answering with nothing makes an override's own message id unusable: the rebuild
  // drops an empty AI message, so a note keyed to it matches no turn. It is the anchor's question
  // ("does the transcript still show this id?") asked at the other end, so both share one placement.
  test("a note whose reply the rebuild dropped renders after the message it judged", () => {
    const out = applyTurnNotes(
      [
        turn("user", "primeira", "h1"),
        turn("user", "segunda", "h2"),
        turn("assistant", "resposta", "a2"),
      ],
      [
        note({
          messageId: "a1",
          userMessageId: "h1",
          reply: "",
          guardrails: [
            {
              type: "guardrail",
              direction: "input",
              outcome: "unavailable",
            },
          ],
        }),
      ],
    );
    expect(shape(out)).toEqual([
      "user:primeira",
      "assistant:",
      "user:segunda",
      "assistant:resposta",
    ]);
    expect(out[1]?.trace).toEqual([
      { type: "guardrail", direction: "input", outcome: "unavailable" },
    ]);
    // The agent said nothing; the guardrail did not take anything away. Reading suppression off the
    // empty text rather than off the verdict would report a moderation that never happened.
    expect(out[1]?.suppressed).toBeUndefined();
  });

  test("...and reports suppression when that is what the verdict says", () => {
    const out = applyTurnNotes(
      [turn("user", "oi", "h1")],
      [
        note({
          messageId: "a1",
          userMessageId: "h1",
          reply: "",
          guardrails: [
            {
              type: "guardrail",
              direction: "output",
              outcome: "suppressed",
            },
          ],
        }),
      ],
    );
    expect(out[1]).toMatchObject({ role: "assistant", suppressed: true });
  });

  test("a dropped reply with no user message to follow lands at the end", () => {
    const out = applyTurnNotes(
      [turn("user", "oi", "h1"), turn("assistant", "r", "a1")],
      [note({ messageId: "gone", userMessageId: null, reply: "T" })],
    );
    expect(shape(out)).toEqual(["user:oi", "assistant:r", "assistant:T"]);
  });

  test("an unresolvable anchor still renders, at the end", () => {
    const out = applyTurnNotes(
      [turn("user", "oi"), turn("assistant", "r", "a1")],
      [note({ anchorMessageId: "gone", userText: "bloqueada", reply: "T" })],
    );
    expect(shape(out)).toEqual([
      "user:oi",
      "assistant:r",
      "user:bloqueada",
      "assistant:T",
    ]);
  });
});
