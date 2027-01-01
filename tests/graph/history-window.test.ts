import { describe, expect, test } from "bun:test";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { selectHistoryWindow } from "@/graph/history-window";
import {
  HUMAN_HANDBACK_NOTE,
  humanHandbackMessage,
  OTHER_AGENT_UNTOLD_NOTE,
  otherAgentAttemptNote,
  otherAgentUntoldNote,
  UNDELIVERED_REPLY_NOTE,
  undeliveredReplyNote,
} from "@/graph/markers";

// Decision table for the history ceiling. The counter is synthetic on purpose: what is under test
// is the RULE (where the window opens and what it is never allowed to drop), not the tokenizer,
// which has its own test. Every message costs 10, so a budget reads as "how many messages fit".
const EACH = 10;
const count = () => EACH;

// h=human, a=assistant, A=assistant WITH tool calls, t=tool result. Index in the string is the
// index in the history, which is what the expectations below refer to.
function build(shape: string): BaseMessage[] {
  return [...shape].map((c, i) => {
    if (c === "h") return new HumanMessage(`h${i}`);
    if (c === "t")
      return new ToolMessage({ content: `t${i}`, tool_call_id: `c${i}` });
    if (c === "A") {
      return new AIMessage({
        content: "",
        tool_calls: [{ name: "x", args: {}, id: `c${i + 1}` }],
      });
    }
    return new AIMessage(`a${i}`);
  });
}

describe("selectHistoryWindow", () => {
  // "hahAtahAta": h0 a1 h2 A3 t4 a5 h6 A7 t8 a9 — two attendances, each with a tool loop.
  const SHAPE = "hahAtahAta";
  const LAST_HUMAN = 6;

  const cases: {
    name: string;
    shape?: string;
    max: number | null;
    dropped: number;
  }[] = [
    {
      name: "no ceiling configured: the whole thread travels",
      max: null,
      dropped: 0,
    },
    {
      name: "everything fits: nothing is dropped",
      max: 10 * SHAPE.length,
      dropped: 0,
    },
    {
      name: "budget forces a cut and the window opens on a human message",
      max: 45,
      dropped: LAST_HUMAN,
    },
    {
      name: "candidate start lands on a tool result, so it advances to the next human",
      max: 65,
      dropped: LAST_HUMAN,
    },
    {
      name: "candidate start lands mid tool loop, so it advances to the next human",
      max: 75,
      dropped: LAST_HUMAN,
    },
    {
      name: "the turn being answered does not fit, and travels anyway",
      max: 35,
      dropped: LAST_HUMAN,
    },
    {
      name: "no human message anywhere: no safe boundary, so nothing is dropped",
      shape: "ata",
      max: 10,
      dropped: 0,
    },
    {
      name: "history begins on a non-human message but fits: still untouched",
      shape: "aha",
      max: 100,
      dropped: 0,
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const history = build(c.shape ?? SHAPE);
      const window = selectHistoryWindow(history, c.max, count);
      expect(window.dropped).toBe(c.dropped);
      expect(window.kept.length).toBe(history.length - c.dropped);
      // Whatever the budget said, a trimmed window always opens on a human message.
      if (c.dropped > 0) expect(window.kept[0]?.getType()).toBe("human");
    });
  }

  test("a window that had to overshoot reports the size it actually sent", () => {
    const history = build(SHAPE);
    // 35 fits three messages; the floor keeps four (h6 a7 t8 a9), so the report must say 40.
    const window = selectHistoryWindow(history, 35, count);
    expect(window.tokens).toBe(40);
    expect(window.tokens).toBeGreaterThan(35);
  });

  test("the last human message and everything after it are never dropped", () => {
    const history = build(SHAPE);
    for (const max of [20, 35, 45, 65, 75, 95]) {
      const kept = selectHistoryWindow(history, max, count).kept;
      expect(kept.length).toBeGreaterThanOrEqual(history.length - LAST_HUMAN);
      expect(kept).toContain(history[LAST_HUMAN] as BaseMessage);
      expect(kept.at(-1)).toBe(history.at(-1) as BaseMessage);
    }
  });

  // NOTE: INVARIANT 5: a hand-back note sits immediately before the customer's message and is a
  // human message like any other, so without the exception a turn whose own message eats the budget
  // would open on the customer and leave the note behind. That loss is PERMANENT (the note is in the
  // thread, so the decision reads it as already announced and never writes another), and the turn
  // would answer from the transfer context, the silence the note exists to end.
  test("a hand-back note before the opener travels with it", () => {
    const history = [
      new HumanMessage("velho"),
      new AIMessage("resposta velha"),
      humanHandbackMessage(42),
      new HumanMessage("um texto enorme colado pelo cliente"),
    ];
    // A budget of one message: only the customer's own fits.
    const window = selectHistoryWindow(history, EACH, count);
    expect(window.kept).toHaveLength(2);
    expect(String(window.kept[0]?.content)).toBe(HUMAN_HANDBACK_NOTE);
    expect(String(window.kept[1]?.content)).toBe(
      "um texto enorme colado pelo cliente",
    );
  });

  // And it is the NOTE that earns the exception, not "whatever precedes the opener": an ordinary
  // message there is dropped like any other, which is what the ceiling is for.
  test("an ordinary message before the opener is still dropped", () => {
    const history = [
      new HumanMessage("velho"),
      new AIMessage("resposta velha"),
      new HumanMessage("um texto enorme colado pelo cliente"),
    ];
    const window = selectHistoryWindow(history, EACH, count);
    expect(window.kept).toHaveLength(1);
    expect(String(window.kept[0]?.content)).toBe(
      "um texto enorme colado pelo cliente",
    );
  });

  // The note a superseded turn leaves after an act reads "the actions above". Opened on the note, or
  // with the note left just outside, the window would hand the next turn a fact about nothing.
  describe("an undelivered-reply note travels with the act it speaks of", () => {
    const history = () => [
      new HumanMessage("velho"),
      new AIMessage("resposta velha"),
      new HumanMessage("pode ser terça"),
      new AIMessage({
        content: "",
        tool_calls: [{ name: "calendar_create_event", args: {}, id: "c4" }],
      }),
      new ToolMessage({ content: "criado", tool_call_id: "c4" }),
      undeliveredReplyNote(42),
      new HumanMessage("e o endereço?"),
    ];
    const opened = (kept: BaseMessage[]) => kept.map((m) => String(m.content));

    test("when the cut would open on the note", () => {
      // Two fit: the note and the newer message.
      const window = selectHistoryWindow(history(), 2 * EACH, count);
      expect(opened(window.kept)).toEqual([
        "pode ser terça",
        "",
        "criado",
        UNDELIVERED_REPLY_NOTE,
        "e o endereço?",
      ]);
    });

    test("when the newer message alone takes the whole budget", () => {
      const window = selectHistoryWindow(history(), EACH, count);
      expect(opened(window.kept)[0]).toBe("pode ser terça");
      expect(window.dropped).toBe(2);
    });

    test("two acts superseded in a row both travel", () => {
      const twice = [
        new HumanMessage("velho"),
        new HumanMessage("pode ser terça"),
        new AIMessage({
          content: "",
          tool_calls: [{ name: "calendar_create_event", args: {}, id: "c2" }],
        }),
        new ToolMessage({ content: "criado", tool_call_id: "c2" }),
        undeliveredReplyNote(42),
        new HumanMessage("manda o endereço por email"),
        new AIMessage({
          content: "",
          tool_calls: [{ name: "send_email", args: {}, id: "c6" }],
        }),
        new ToolMessage({ content: "enviado", tool_call_id: "c6" }),
        undeliveredReplyNote(42),
        new HumanMessage("e o horário?"),
      ];
      const window = selectHistoryWindow(twice, EACH, count);
      expect(opened(window.kept)[0]).toBe("pode ser terça");
      expect(window.dropped).toBe(1);
    });

    // The edge check looks one message before the opener, and an opener at index 0 has none.
    test("a lone oversized message still travels", () => {
      const lone = [new HumanMessage("um texto enorme")];
      const window = selectHistoryWindow(lone, 1, () => 2);
      expect(window.kept).toEqual(lone);
    });

    test("and an older note far from the edge is cut like anything else", () => {
      const older = [
        ...history(),
        new AIMessage("O endereço é Rua X."),
        new HumanMessage("obrigado"),
        new AIMessage("Por nada!"),
        new HumanMessage("até"),
      ];
      const window = selectHistoryWindow(older, 2 * EACH, count);
      expect(opened(window.kept)).toEqual(["até"]);
    });
  });

  test("counts each message once instead of re-counting the whole prefix", () => {
    const history = build(SHAPE);
    const seen = new Map<BaseMessage, number>();
    const window = selectHistoryWindow(history, 45, (m) => {
      seen.set(m, (seen.get(m) ?? 0) + 1);
      return EACH;
    });
    // NOTE: Guards against an O(n^2) walk that re-counts the surviving prefix on every step. The
    // walk visits the four that fit and the one that did not, each once.
    expect(
      [...seen.entries()].map(([m, times]) => [history.indexOf(m), times]),
    ).toEqual([
      [9, 1],
      [8, 1],
      [7, 1],
      [6, 1],
      [5, 1],
    ]);
    expect(window).toEqual({ kept: history.slice(6), dropped: 6, tokens: 40 });
  });

  test("what another agent did before the input travels with it, over the ceiling too", () => {
    const seen = (before: BaseMessage[]) => {
      const history = [
        new HumanMessage("velha"),
        new AIMessage("resposta"),
        ...before,
        new HumanMessage("pergunta"),
        ...build("At"),
      ];
      // Room for the reader's own step alone.
      return selectHistoryWindow(history, 2 * EACH, count).kept.map(
        (m) => String(m.content).split("\n")[0],
      );
    };
    const own = ["pergunta", "", "t1"];
    const attempt = otherAgentAttemptNote("Vou ver.");
    const wrote = String(attempt.content).split("\n")[0] as string;
    expect(seen([])).toEqual(own);
    expect(seen([otherAgentUntoldNote()])).toEqual([
      OTHER_AGENT_UNTOLD_NOTE,
      ...own,
    ]);
    const all = [HUMAN_HANDBACK_NOTE, wrote, OTHER_AGENT_UNTOLD_NOTE, ...own];
    expect(
      seen([humanHandbackMessage(7), attempt, otherAgentUntoldNote()]),
    ).toEqual(all);
    expect(
      seen([attempt, otherAgentUntoldNote(), humanHandbackMessage(7)]),
    ).toEqual([wrote, OTHER_AGENT_UNTOLD_NOTE, HUMAN_HANDBACK_NOTE, ...own]);
    // One hand-back note only, when no note of another agent stands between them.
    expect(seen([humanHandbackMessage(7), humanHandbackMessage(7)])).toEqual([
      HUMAN_HANDBACK_NOTE,
      ...own,
    ]);
  });

  test("a note of another agent between an act and the note about it does not cut the act", () => {
    const lost = undeliveredReplyNote(7, "u1");
    const history = [
      new HumanMessage("velha"),
      new AIMessage("resposta"),
      otherAgentUntoldNote(),
      new HumanMessage("h1"),
      ...build("At"),
      otherAgentUntoldNote(),
      lost,
      new HumanMessage("pergunta"),
      ...build("At"),
    ];
    expect(selectHistoryWindow(history, 2 * EACH, count).kept).toEqual(
      history.slice(2),
    );
  });
});
