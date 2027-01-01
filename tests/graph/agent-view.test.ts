import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import { z } from "zod";
import { agentView } from "@/graph/agent-view";
import { buildClientToolStubs } from "@/graph/client-tools";
import { buildAgentGraph } from "@/graph/graph";
import {
  agentStamp,
  besideCallStamp,
  conversationStamp,
  droppedCallsStamp,
  humanAgentMessage,
  humanHandbackMessage,
  isOtherAgentNote,
  isUndeliveredReplyNote,
  markedByAgent,
  markedNoEffect,
  markedSaid,
  markedTookReply,
  memoryHeadMessage,
  nudgeMessage,
  OTHER_AGENT_ACTED_NOTE,
  OTHER_AGENT_ATTEMPT_NOTE,
  OTHER_AGENT_SAID_NOTE,
  OTHER_AGENT_UNTOLD_NOTE,
  proactiveRecordMessage,
  saidInCall,
  sentInPlace,
  sourceStamp,
  stampedAgentId,
  tookTheReply,
  turnReviewVetoToolResult,
  UNDELIVERED_REPLY_NOTE,
  undeliveredReplyNote,
  wasSentInPlace,
} from "@/graph/markers";
import { QUOTE_MARK, quotedHistory } from "@/graph/quote";
import { rememberWhatWasSent } from "@/graph/refused-turn";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { currentCallKey, sayInCall } from "@/graph/tools/call-scope";
import { reserveHandoff } from "@/graph/tools/native";
import { markedSensitive, SENSITIVE_KWARG } from "@/graph/tools/sensitive";
import { unclippedContext } from "@/modules/guardrails/context";
import { customerTurn } from "@/modules/guardrails/turn-review";
import { renderTranscript } from "@/modules/memory/summarize";

const by = (agent: string | null) => (agent ? agentStamp(agent) : {});
const h = (id: string, content: string, kwargs = {}) =>
  new HumanMessage({ id, content, additional_kwargs: kwargs });
const say = (agent: string | null, id: string, content: string) =>
  new AIMessage({ id, content, additional_kwargs: by(agent) });
const ask = (
  agent: string | null,
  id: string,
  content: string,
  ...calls: string[]
) =>
  new AIMessage({
    id,
    content,
    additional_kwargs: by(agent),
    tool_calls: calls.map((c) => ({ id: c, name: "consulta", args: {} })),
  });
const got = (agent: string | null, call: string, kwargs = {}) =>
  new ToolMessage({
    id: `r-${call}`,
    tool_call_id: call,
    name: "consulta",
    content: `RES-${call}`,
    additional_kwargs: { ...by(agent), ...kwargs },
  });

const as = (agentId: string, inboxAgentId = agentId) => ({
  agentId,
  inboxAgentId,
});
const lines = (messages: BaseMessage[]) =>
  messages.map((m) => `${m.getType()}:${String(m.content)}`);

describe("agentView", () => {
  test("a thread with one agent, stamped or not, is handed back as the same array", () => {
    const thread = [
      h("h1", "oi"),
      ask(null, "a1", "", "c1"),
      got(null, "c1"),
      say(null, "a2", "Olá."),
      h("h2", "e aí"),
      ask("A", "a3", "", "c2"),
      got("A", "c2"),
      say("A", "a4", "Tudo."),
    ];
    expect(agentView(thread, as("A"))).toBe(thread);
  });

  test("messages with no agent are the inbox agent's, whoever reads", () => {
    const thread = [
      h("h1", "oi"),
      ask(null, "a1", "Vou ver.", "c1"),
      got(null, "c1"),
      say(null, "a2", "Olá."),
      h("h2", "e aí"),
    ];
    expect(agentView(thread, as("A", "A"))).toBe(thread);
    expect(lines(agentView(thread, as("B", "A")))).toEqual([
      "human:oi",
      "ai:Vou ver.",
      "ai:Olá.",
      "human:e aí",
    ]);
  });

  test("a step written before the stamp and answered after it belongs to who answered it", () => {
    const thread = [
      h("h1", "oi"),
      ask(null, "a1", "", "c1"),
      got("A", "c1"),
      say("A", "a2", "Olá."),
      h("h2", "e aí"),
    ];
    expect(lines(agentView(thread, as("B")))).toEqual([
      "human:oi",
      "ai:Olá.",
      "human:e aí",
    ]);
  });

  test("nothing of the thread is changed, and no copy keeps a call, reasoning or an id", () => {
    const step = new AIMessage({
      id: "msg_1",
      content: [
        { type: "thinking", thinking: "PENSO", signature: "s" },
        { type: "text", text: "Vou ver." },
        { type: "tool_use", id: "c1", name: "consulta", input: { q: "ARG" } },
      ],
      tool_calls: [{ id: "c1", name: "consulta", args: { q: "ARG" } }],
      invalid_tool_calls: [{ id: "c9", name: "consulta", args: "{ARG" }],
      additional_kwargs: {
        ...by("A"),
        reasoning: { id: "rs_1", summary: ["PENSO"] },
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "consulta", arguments: "ARG" },
          },
        ],
        __gemini_function_call_thought_signatures__: { c1: "s" },
      },
      response_metadata: {
        output: [
          { type: "reasoning", id: "rs_1" },
          { type: "function_call", call_id: "c1", arguments: "ARG" },
        ],
      },
    });
    const thread = [
      h("h1", "oi"),
      step,
      got("A", "c1"),
      say("A", "a2", "Pronto."),
      h("h2", "ok"),
    ];
    const before = JSON.stringify(thread);
    const seen = agentView(thread, as("B"));
    expect(JSON.stringify(thread)).toBe(before);
    const copy = seen[1] as AIMessage;
    expect(copy.content).toBe("Vou ver.");
    expect(copy.id).toBeUndefined();
    expect(copy.tool_calls).toEqual([]);
    expect(copy.invalid_tool_calls).toEqual([]);
    expect(copy.additional_kwargs).toEqual(besideCallStamp());
    expect(copy.response_metadata).toEqual({});
    expect(JSON.stringify(seen)).not.toMatch(/ARG|PENSO|RES-c1/);
  });

  test("the customer, the team, the earlier attendances and the send records are everybody's", () => {
    const shared = [
      memoryHeadMessage("RESUMO", "head"),
      proactiveRecordMessage(7, "REGISTRO", {
        dispatchId: "d",
        answerUntil: null,
      }),
      h("h1", "oi"),
      humanAgentMessage(7, "Aqui é a Ana."),
      humanHandbackMessage(7),
      h("h2", "e agora"),
    ];
    const thread = [
      ...shared.slice(0, 3),
      ask("A", "a1", "", "c1"),
      markedNoEffect(got("A", "c1")),
      ...shared.slice(3),
    ];
    const seen = agentView(thread, as("B"));
    expect(seen).toEqual(shared);
    for (const [i, m] of seen.entries()) expect(m).toBe(shared[i] as never);
  });

  test("the text of a sensitive step keeps its mark, in place and in an attempt", () => {
    const thread = [
      h("h1", "oi"),
      markedSensitive(ask("A", "a1", "Um.", "c1")),
      got("A", "c1"),
      h("h2", "ok"),
      markedSensitive(ask("A", "a2", "Dois.", "c2")),
      got("A", "c2"),
    ];
    const marked = agentView(thread, as("B")).filter(
      (m) => m.additional_kwargs[SENSITIVE_KWARG] === true,
    );
    expect(marked.map((m) => String(m.content))).toEqual([
      "Um.",
      `${OTHER_AGENT_ATTEMPT_NOTE}\n\nDois.`,
    ]);
  });

  describe("an attempt another agent made at the input being answered", () => {
    const attempt = [
      h("h0", "oi"),
      say("A", "a0", "Olá."),
      h("h1", "quero marcar"),
      ask("A", "a1", "Vou ver.", "c1"),
      got("A", "c1"),
      ask("A", "a2", "Quase lá.", "c2"),
      got("A", "c2"),
    ];
    const note = (t: string) => `human:${OTHER_AGENT_ATTEMPT_NOTE}\n\n${t}`;

    test("goes ahead of the input, in the order it was written, and the input ends the request", () => {
      const seen = agentView(attempt, as("B"));
      expect(lines(seen)).toEqual([
        "human:oi",
        "ai:Olá.",
        note("Vou ver."),
        note("Quase lá."),
        `human:${OTHER_AGENT_UNTOLD_NOTE}`,
        "human:quero marcar",
      ]);
      expect(seen.filter(isOtherAgentNote)).toHaveLength(3);
    });

    test("stays there once the reader's own steps follow it, in this turn and the next", () => {
      const more = [
        ...attempt,
        ask("B", "b1", "", "c3"),
        got("B", "c3"),
        say("B", "b2", "Marcado."),
        h("h2", "obrigado"),
      ];
      expect(lines(agentView(more, as("B")))).toEqual([
        "human:oi",
        "ai:Olá.",
        note("Vou ver."),
        note("Quase lá."),
        `human:${OTHER_AGENT_UNTOLD_NOTE}`,
        "human:quero marcar",
        "ai:",
        "tool:RES-c3",
        "ai:Marcado.",
        "human:obrigado",
      ]);
    });

    test("leaves the reader's own earlier attempt where it is", () => {
      const thread = [
        h("h1", "quero marcar"),
        ask("B", "b1", "", "c1"),
        got("B", "c1"),
        ask("A", "a1", "Vou ver.", "c2"),
        got("A", "c2"),
      ];
      expect(lines(agentView(thread, as("B")))).toEqual([
        note("Vou ver."),
        `human:${OTHER_AGENT_UNTOLD_NOTE}`,
        "human:quero marcar",
        "ai:",
        "tool:RES-c1",
      ]);
    });

    test("does not come between a hand-back note and the input after it", () => {
      const thread = [
        h("h0", "oi"),
        humanHandbackMessage(7),
        h("h1", "quero marcar"),
        ask("A", "a1", "Vou ver.", "c1"),
        got("A", "c1"),
      ];
      const seen = agentView(thread, as("B"));
      expect(seen.map((m) => m.id)).toEqual([
        "h0",
        undefined,
        undefined,
        undefined,
        "h1",
      ]);
      expect(seen.slice(1, 3).every(isOtherAgentNote)).toBe(true);
    });

    test("leaves one copy of an input written twice, the later one", () => {
      const input = (id: string) =>
        h(id, "quero marcar", {
          ...conversationStamp(7),
          ...sourceStamp("message:1"),
        });
      const thread = [
        input("h1"),
        ask("A", "a1", "Vou ver.", "c1"),
        got("A", "c1"),
        input("h2"),
      ];
      const seen = agentView(thread, as("B"));
      expect(lines(seen)).toEqual([
        note("Vou ver."),
        `human:${OTHER_AGENT_UNTOLD_NOTE}`,
        "human:quero marcar",
      ]);
      expect(seen.at(-1)?.id).toBe("h2");
      // For the agent whose steps stand between them, both stay.
      expect(agentView(thread, as("A"))).toBe(thread);
    });

    test("leaves one copy too when the repair already took the attempt's call out", () => {
      const nudge = (id: string) => nudgeMessage("diretiva", 7, "job:1", id);
      const asked = ask("A", "a1", "Vou ver.", "c1");
      const thread = [
        nudge("n1"),
        new AIMessage({
          id: "a1",
          content: "Vou ver.",
          additional_kwargs: { ...by("A"), ...droppedCallsStamp(asked, 1) },
        }),
        nudge("n2"),
      ];
      expect(agentView(thread, as("B")).map((m) => m.id)).toEqual([
        undefined,
        "n2",
      ]);
    });

    test("an answered input is not a copy: a finished reply stands between the two", () => {
      const input = (id: string) =>
        h(id, "oi", { ...conversationStamp(7), ...sourceStamp("message:1") });
      const thread = [input("h1"), say("A", "a1", "Olá."), input("h2")];
      expect(lines(agentView(thread, as("B")))).toEqual([
        "human:oi",
        "ai:Olá.",
        "human:oi",
      ]);
    });
  });

  describe("the undelivered-reply note", () => {
    const note = () => undeliveredReplyNote(7, "u1");
    test("is the thread's own message to the agent that acted", () => {
      const u = note();
      const thread = [
        h("h0", "oi"),
        ask("B", "b0", "", "c0"),
        got("B", "c0"),
        h("h1", "marca"),
        ask("A", "a1", "", "c1"),
        got("A", "c1"),
        u,
        h("h2", "deixa"),
      ];
      expect(agentView(thread, as("A"))).toContain(u);
      const other = agentView(thread, as("B"));
      expect(other.map((m) => String(m.content))).toContain(
        OTHER_AGENT_ACTED_NOTE,
      );
      // Not the marker the history window pulls an act back for.
      expect(other.some(isUndeliveredReplyNote)).toBe(false);
    });

    test("follows the calls that ran nearest above it", () => {
      const thread = [
        h("h1", "marca"),
        ask("A", "a1", "", "c1"),
        got("A", "c1"),
        ask("B", "b1", "", "c2"),
        got("B", "c2"),
        note(),
        h("h2", "deixa"),
      ];
      expect(lines(agentView(thread, as("B")))).toContain(
        `human:${UNDELIVERED_REPLY_NOTE}`,
      );
      // A call the review refused did nothing, so it is not the action the note speaks of.
      const refused = turnReviewVetoToolResult(
        { id: "c2", name: "consulta" },
        "não",
      );
      thread[4] = refused;
      expect(lines(agentView(thread, as("B")))).toContain(
        `human:${OTHER_AGENT_ACTED_NOTE}`,
      );
    });

    test("neither note about another agent is the customer's words to a reviewer", () => {
      const thread = [
        h("h1", "marca", conversationStamp(7)),
        ask("A", "a1", "", "c1"),
        got("A", "c1"),
        note(),
        h("h2", "deixa", conversationStamp(7)),
        ask("A", "a2", "Vou ver.", "c2"),
        got("A", "c2"),
      ];
      expect(
        customerTurn(agentView(thread, as("B"))).messages.map((m) => m.text),
      ).toEqual(["marca", "deixa"]);
    });
  });

  describe("another agent acted and never got to a reply", () => {
    const UNTOLD = `human:${OTHER_AGENT_UNTOLD_NOTE}`;
    const seen = (...turn: BaseMessage[]) =>
      lines(agentView([h("h1", "marca"), ...turn, h("h2", "e aí?")], as("B")));
    const act = [ask("A", "a1", "", "c1"), got("A", "c1")];

    test("the next message is read with the note, right before it", () => {
      expect(seen(...act)).toEqual(["human:marca", UNTOLD, "human:e aí?"]);
      // Also when it had written something beside the call, or while the call ran.
      expect(seen(ask("A", "a1", "Vou ver.", "c1"), got("A", "c1"))).toEqual([
        "human:marca",
        "ai:Vou ver.",
        UNTOLD,
        "human:e aí?",
      ]);
      expect(
        seen(
          act[0] as BaseMessage,
          markedSaid(got("A", "c1"), [{ text: "Um instante." }]),
        ).slice(1, -1),
      ).toEqual(["ai:Um instante.", UNTOLD]);
      // A turn that finished with nothing written told nobody either, and a holding message is no result.
      expect(seen(...act, say("A", "a2", ""))).toContain(UNTOLD);
      expect(
        seen(
          act[0] as BaseMessage,
          markedSaid(got("A", "c1"), [{ text: "Um instante.", holding: true }]),
          say("A", "a2", ""),
        ).slice(1, -1),
      ).toEqual(["ai:Um instante.", UNTOLD]);
    });

    test("the same message, redone by the reader, comes after it, and keeps it in later rounds", () => {
      const thread = [h("h1", "marca"), ...act];
      expect(lines(agentView(thread, as("B")))).toEqual([
        UNTOLD,
        "human:marca",
      ]);
      thread.push(ask("B", "b1", "", "c2"), got("B", "c2"));
      expect(lines(agentView(thread, as("B")))).toEqual([
        UNTOLD,
        "human:marca",
        "ai:",
        "tool:RES-c2",
      ]);
    });

    test("the reader acted after it and lost its reply: both are known, each by its own note", () => {
      const lost = undeliveredReplyNote(7, "u1");
      expect(
        seen(...act, ask("B", "b1", "", "c2"), got("B", "c2"), lost),
      ).toEqual([
        UNTOLD,
        "human:marca",
        "ai:",
        "tool:RES-c2",
        `human:${String(lost.content)}`,
        "human:e aí?",
      ]);
    });

    test("a repaired or refused call after it does not hide it", () => {
      const refused = turnReviewVetoToolResult(
        { id: "c2", name: "consulta" },
        "não",
      );
      expect(seen(...act, ask("A", "a2", "Vou ver.", "c2"), refused)).toContain(
        UNTOLD,
      );
    });

    test("no note where the customer was told, the agent chose what to tell, or nothing was done", () => {
      const skipped = new ToolMessage({
        id: "r2",
        tool_call_id: "c2",
        name: "skip_reply",
        content: "ok",
        additional_kwargs: { ...by("A"), fazer_skip_reply: true },
      });
      const refused = turnReviewVetoToolResult(
        { id: "c1", name: "consulta" },
        "não",
      );
      const turns: Record<string, BaseMessage[]> = {
        "a reply after it": [...act, say("A", "a2", "Marcado.")],
        "the reply was written beside the call": [
          ask("A", "a1", "Marcado.", "c1"),
          got("A", "c1"),
          say("A", "a2", ""),
        ],
        "said through the call, and finished": [
          act[0] as BaseMessage,
          markedSaid(got("A", "c1"), [{ text: "Segue." }]),
          say("A", "a2", ""),
        ],
        "a silence it chose": [...act, ask("A", "a2", "", "c2"), skipped],
        "a transfer that took the reply": [
          ...act,
          ask("A", "a2", "", "c2"),
          markedTookReply(got("A", "c2")),
        ],
        "a call that did nothing": [
          act[0] as BaseMessage,
          markedNoEffect(got("A", "c1")),
        ],
        "a call that never ran": [act[0] as BaseMessage, refused],
        "the thread's own note": [...act, undeliveredReplyNote(7, "u1")],
        "the reader's own act": [ask("B", "b1", "", "c1"), got("B", "c1")],
      };
      // With a word of A elsewhere, so the thread always has two agents.
      for (const [name, turn] of Object.entries(turns))
        expect([
          name,
          lines(
            agentView(
              [
                h("h0", "oi"),
                say("A", "a0", "Olá."),
                h("h1", "marca"),
                ...turn,
                h("h2", "e aí?"),
              ],
              as("B"),
            ),
          ).includes(UNTOLD),
        ]).toEqual([name, false]);
    });

    test("what one turn said or chose does not answer for the act of the next", () => {
      const before: BaseMessage[][] = [
        [say("A", "a0", "Oi.")],
        [ask("A", "a0", "", "c0"), markedTookReply(got("A", "c0"))],
      ];
      for (const turn of before)
        expect(
          lines(
            agentView(
              [
                h("h0", "oi"),
                ...turn,
                h("h1", "marca"),
                ...act,
                say("A", "a2", ""),
                h("h2", "e aí?"),
              ],
              as("B"),
            ),
          ).slice(-3),
        ).toEqual(["human:marca", UNTOLD, "human:e aí?"]);
    });

    test("one turn's reply does not answer for the act of the one before it", () => {
      expect(
        lines(
          agentView(
            [
              h("h1", "marca"),
              ...act,
              h("h2", "e aí?"),
              say("A", "a2", "Oi."),
              h("h3", "ok"),
            ],
            as("B"),
          ),
        ),
      ).toEqual(["human:marca", UNTOLD, "human:e aí?", "ai:Oi.", "human:ok"]);
    });
  });

  test("text after a transfer whose line did not go out is left out too", () => {
    expect(
      lines(
        agentView(
          [
            h("h1", "oi"),
            ask("A", "a1", "", "c1"),
            markedTookReply(got("A", "c1")),
            say("A", "a2", "Já vem."),
            h("h2", "ok"),
          ],
          as("B"),
        ),
      ),
    ).toEqual(["human:oi", "human:ok"]);
  });

  test("another agent's reply still shows the message it quoted, and only that reply", () => {
    const thread = [
      h("h1", "qual?"),
      ask("A", "a1", "", "c1"),
      got("A", "c1", { [QUOTE_MARK]: "Lembrete" }),
      say("A", "a2", "Esse."),
      h("h2", "ok"),
      say("A", "a3", "Certo."),
      h("h3", "tchau"),
    ];
    const own = lines(quotedHistory(agentView(thread, as("A"))));
    const other = lines(quotedHistory(agentView(thread, as("B"))));
    expect(own[3]).toContain("Lembrete");
    expect(other).toEqual(own.filter((_, i) => i !== 1 && i !== 2));
  });

  describe("words that exist only inside another agent's call", () => {
    const said = (call: string, text: string, closing?: true) => {
      const result = markedSaid(got("A", call), [
        { text, ...(closing ? { closing } : {}) },
      ]);
      return closing ? markedTookReply(result) : result;
    };

    test("take the place of the result, after the text beside the call and in the order of the calls", () => {
      const thread = [
        h("h1", "oi"),
        ask("A", "a1", "Vou ver.", "c1", "c2"),
        said("c1", "Primeira."),
        said("c2", "Segunda."),
        say("A", "a2", "Pronto."),
        h("h2", "ok"),
      ];
      expect(lines(agentView(thread, as("B")))).toEqual([
        "human:oi",
        "ai:Vou ver.",
        "ai:Primeira.",
        "ai:Segunda.",
        "ai:Pronto.",
        "human:ok",
      ]);
      expect(agentView(thread, as("A"))).toBe(thread);
    });

    test("a closing line ends that turn alone, and carries the quote", () => {
      const thread = [
        h("h1", "oi"),
        ask("A", "a1", "", "c0", "c1"),
        got("A", "c0", { [QUOTE_MARK]: "Lembrete" }),
        said("c1", "Vou chamar alguém.", true),
        say("A", "a2", "Já vem."),
        h("h2", "ok"),
        say("A", "a3", "Voltei."),
        h("h3", "tchau"),
      ];
      const seen = agentView(thread, as("B"));
      expect(lines(seen)).toEqual([
        "human:oi",
        "ai:Vou chamar alguém.",
        "human:ok",
        "ai:Voltei.",
        "human:tchau",
      ]);
      expect(seen.map((m) => m.additional_kwargs[QUOTE_MARK])).toEqual([
        undefined,
        "Lembrete",
        undefined,
        undefined,
        undefined,
      ]);
    });

    test("what stood in the draft's place after a closing line was sent, so it stays", () => {
      const thread = (last: BaseMessage) => [
        h("h1", "oi"),
        ask("A", "a1", "", "c1"),
        said("c1", "Vou chamar alguém.", true),
        markedByAgent(last, "A"),
        h("h2", "ok"),
      ];
      const seen = (last: BaseMessage) =>
        lines(agentView(thread(last), as("B"))).slice(1, -1);
      expect(seen(sentInPlace("Texto do operador.", "a2"))).toEqual([
        "ai:Vou chamar alguém.",
        "ai:Texto do operador.",
      ]);
      for (const unsent of [
        sentInPlace("", "a2"),
        new AIMessage({ id: "a2", content: "Rascunho." }),
      ])
        expect(seen(unsent)).toEqual(["ai:Vou chamar alguém."]);
    });

    test("a reviewer reads what a call said, and not the text beside it", () => {
      const seen = agentView(
        [
          h("h1", "oi"),
          ask("A", "a1", "Penso em cobrar.", "c1"),
          said("c1", "Só um instante."),
          say("A", "a2", "Pronto."),
          h("h2", "sim"),
        ],
        as("B"),
      );
      expect(lines(seen)).toContain("ai:Penso em cobrar.");
      expect(unclippedContext(seen, 20).map((m) => m.text)).toEqual([
        "oi",
        "Só um instante.",
        "Pronto.",
        "sim",
      ]);
    });

    test("a holding message leaves the quote for the reply", () => {
      const seen = agentView(
        [
          h("h1", "oi"),
          ask("A", "a1", "", "c0", "c1"),
          got("A", "c0", { [QUOTE_MARK]: "Lembrete" }),
          said("c1", "Um instante."),
          say("A", "a2", "Esse."),
          h("h2", "ok"),
        ],
        as("B"),
      );
      expect(seen[1]?.additional_kwargs[QUOTE_MARK]).toBeUndefined();
      expect(seen[2]?.additional_kwargs[QUOTE_MARK]).toBe("Lembrete");
    });

    test("in an attempt at the input being answered they are said to have been sent, ahead of it", () => {
      const seen = agentView(
        [
          h("h1", "oi"),
          ask("A", "a1", "Vou ver.", "c1"),
          markedSensitive(said("c1", "Um instante.")),
        ],
        as("B"),
      );
      expect(lines(seen)).toEqual([
        `human:${OTHER_AGENT_ATTEMPT_NOTE}\n\nVou ver.`,
        `human:${OTHER_AGENT_SAID_NOTE}\n\nUm instante.`,
        `human:${OTHER_AGENT_UNTOLD_NOTE}`,
        "human:oi",
      ]);
      expect(seen[1]?.additional_kwargs[SENSITIVE_KWARG]).toBe(true);
    });

    test("no note about another agent names a tool, a failure or what it returned", () => {
      const thread = [
        h("h1", "oi"),
        ask("A", "a1", "", "c1"),
        new ToolMessage({
          id: "r1",
          tool_call_id: "c1",
          name: "consulta",
          status: "error",
          content: "HTTP 503 SEGREDO",
          additional_kwargs: by("A"),
        }),
        undeliveredReplyNote(1, "n1"),
        h("h2", "ok"),
      ];
      expect(lines(agentView(thread, as("B")))).toEqual([
        "human:oi",
        `human:${OTHER_AGENT_ACTED_NOTE}`,
        "human:ok",
      ]);
      for (const note of [
        OTHER_AGENT_ACTED_NOTE,
        OTHER_AGENT_ATTEMPT_NOTE,
        OTHER_AGENT_SAID_NOTE,
        OTHER_AGENT_UNTOLD_NOTE,
      ])
        expect(note).not.toMatch(/falh|erro|ferramenta/i);
    });
  });

  test("a quote marks one reply: not the next one, and none past the customer's next message", () => {
    const quoting = [
      h("h1", "qual?"),
      ask("A", "a1", "", "c1"),
      got("A", "c1", { [QUOTE_MARK]: "Lembrete" }),
    ];
    const next = [
      ...quoting,
      ask("A", "a2", "Esse.", "c2"),
      got("A", "c2"),
      say("A", "a3", "Certo."),
      h("h2", "ok"),
    ];
    const seen = lines(quotedHistory(agentView(next, as("B"))));
    expect(seen[1]).toContain("Lembrete");
    expect(seen[2]).toBe("ai:Certo.");
    const past = [
      ...quoting,
      h("h2", "oi?"),
      say("A", "a2", "Certo."),
      h("h3", "ok"),
    ];
    expect(lines(quotedHistory(agentView(past, as("B"))))).toEqual([
      "human:qual?",
      `human:${OTHER_AGENT_UNTOLD_NOTE}`,
      "human:oi?",
      "ai:Certo.",
      "human:ok",
    ]);
  });

  test("the summary of an attendance reads the same with and without the agent on its messages", () => {
    const thread = (a: string | null, b: string | null) => [
      h("h1", "marca"),
      ask(a, "a1", "Vou ver.", "c1"),
      got(a, "c1"),
      undeliveredReplyNote(7),
      h("h2", "deixa"),
      say(b, "b1", "Certo."),
    ];
    const plain = renderTranscript(thread(null, null));
    expect(plain).toContain("consulta");
    expect(renderTranscript(thread("A", "B"))).toBe(plain);
  });
});

describe("the graph on a thread two agents wrote", () => {
  const consulta = tool(async () => "RES-B", {
    name: "consulta",
    description: "x",
    schema: z.object({}),
  });

  function scripted(steps: AIMessage[]) {
    const seen: BaseMessage[][] = [];
    const invoke = async (messages: BaseMessage[]) => {
      seen.push(messages);
      return steps.shift() ?? new AIMessage("Fim.");
    };
    return {
      seen,
      model: {
        invoke,
        bindTools: () => ({ invoke }),
      } as unknown as BaseChatModel,
    };
  }

  test("each call of a step keeps its own words, also when it throws, and a transfer knows its call", async () => {
    const handoff = { customerMessage: null, completed: false } as Parameters<
      typeof reserveHandoff
    >[0];
    const speaks = tool(
      async ({ say: text, fail }: { say?: string; fail?: boolean }) => {
        await Promise.resolve();
        sayInCall(text);
        if (fail) throw new Error("caiu");
        if (!text) {
          const claim = reserveHandoff(handoff);
          if (typeof claim !== "string")
            claim.complete({
              line: "Já vem.",
              byOperator: false,
              silent: false,
            });
        }
        return "feito";
      },
      {
        name: "consulta",
        description: "x",
        schema: z.object({
          say: z.string().optional(),
          fail: z.boolean().optional(),
        }),
      },
    );
    const { model } = scripted([
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "k1", name: "consulta", args: { say: "Um." } },
          { id: "k2", name: "consulta", args: { say: "Dois.", fail: true } },
          { id: "k3", name: "consulta", args: {} },
        ],
      }),
    ]);
    const out = await buildAgentGraph({
      primary: { provider: "openai", model: "m" },
      model,
      systemPrompt: "P",
      tools: [speaks],
      agentId: "A",
    }).invoke({ messages: [h("h1", "oi")] });
    const results = (out.messages as BaseMessage[]).filter(
      (m) => m.getType() === "tool",
    ) as ToolMessage[];
    expect(
      results.map((m) => [
        m.tool_call_id,
        m.status,
        saidInCall(m),
        tookTheReply(m),
      ]),
    ).toEqual([
      ["k1", "success", [{ text: "Um." }], false],
      ["k2", "error", [{ text: "Dois." }], false],
      ["k3", "success", [], true],
    ]);
    expect(handoff.callKey as unknown).toBe("id:k3");
    expect(currentCallKey()).toBeNull();
  });

  test("a transfer takes the turn's reply with a line or a chosen silence, and not when it leaves it to the model", async () => {
    const took = async (line: string | null, silent: boolean) => {
      const transfers = tool(
        async () => {
          const claim = reserveHandoff({
            customerMessage: null,
            completed: false,
          });
          if (typeof claim !== "string")
            claim.complete({ line, byOperator: false, silent });
          return "feito";
        },
        { name: "consulta", description: "x", schema: z.object({}) },
      );
      const { model } = scripted([
        new AIMessage({
          content: "",
          tool_calls: [{ id: "k1", name: "consulta", args: {} }],
        }),
      ]);
      const out = await buildAgentGraph({
        primary: { provider: "openai", model: "m" },
        model,
        systemPrompt: "P",
        tools: [transfers],
        agentId: "A",
      }).invoke({ messages: [h("h1", "oi")] });
      return (out.messages as BaseMessage[]).some(tookTheReply);
    };
    expect(await took("Já vem.", false)).toBe(true);
    expect(await took(null, true)).toBe(true);
    expect(await took(null, false)).toBe(false);
  });

  test("a call that repeats an id of the other agent runs, and a reviewer is shown none of the other's calls", async () => {
    const { model, seen } = scripted([ask(null, "b1", "", "call_0")]);
    const reviewed: BaseMessage[][] = [];
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "m" },
      model,
      systemPrompt: "P",
      checkpointer: new MemorySaver(),
      tools: [consulta],
      agentId: "B",
      reviewCall: async (turn) => {
        reviewed.push(turn);
        return null;
      },
      reviewTurnReply: async (turn) => {
        reviewed.push(turn);
        return null;
      },
    });
    const out = await graph.invoke(
      {
        messages: [
          h("h1", "oi"),
          ask("A", "a1", "", "call_0"),
          got("A", "call_0"),
        ],
      },
      { configurable: { thread_id: "ids" } },
    );
    const written = (out.messages as BaseMessage[]).slice(3);
    expect(written.map((m) => String(m.content))).toEqual([
      "",
      "RES-B",
      "Fim.",
    ]);
    expect(written.map(stampedAgentId)).toEqual(["B", "B", "B"]);
    expect(seen).toHaveLength(2);
    expect(reviewed).toHaveLength(2);
    for (const turn of [...reviewed, ...seen])
      expect(JSON.stringify(turn)).not.toContain("RES-call_0");
  });

  for (const withServerTools of [true, false])
    test(`an answer the host's browser gave carries the agent that asked for it (${withServerTools ? "beside server tools" : "alone"})`, async () => {
      const ask1 = new AIMessage({
        content: "",
        tool_calls: [{ id: "c1", name: "navegar", args: {} }],
      });
      const { model } = scripted([ask1]);
      const stubs = buildClientToolStubs([
        {
          name: "navegar",
          description: "abre uma tela",
          parameters: { type: "object", properties: {} },
        },
      ]);
      const graph = buildAgentGraph({
        primary: { provider: "openai", model: "m" },
        model,
        systemPrompt: "P",
        checkpointer: new MemorySaver(),
        ...(withServerTools
          ? { tools: [consulta, ...stubs] }
          : { tools: stubs }),
        clientToolNames: new Set(["navegar"]),
        agentId: "B",
      });
      const config = { configurable: { thread_id: "client" } };
      await graph.invoke({ messages: [h("h1", "abre")] }, config);
      const out = await graph.invoke(
        new Command({
          resume: { c1: { ok: true, result: "ABERTO" } },
        }) as never,
        config,
      );
      const answer = (out.messages as BaseMessage[]).find(
        (m) => m.getType() === "tool",
      ) as BaseMessage;
      expect(String(answer.content)).toContain("ABERTO");
      expect(stampedAgentId(answer)).toBe("B");
    });

  test("the inbox agent can be another than the one that runs", async () => {
    const { model, seen } = scripted([]);
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "m" },
      model,
      systemPrompt: "P",
      agentId: "B",
      inboxAgentId: "A",
    });
    await graph.invoke({
      messages: [
        h("h1", "oi"),
        ask(null, "a1", "", "c1"),
        got(null, "c1"),
        h("h2", "e aí"),
      ],
    });
    expect(JSON.stringify(seen)).not.toContain("RES-c1");
  });

  test("a repeated batch another agent left at the end is repaired, not read as the running agent's stall", async () => {
    const { model, seen } = scripted([]);
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "m" },
      model,
      systemPrompt: "P",
      checkpointer: new MemorySaver(),
      tools: [consulta],
      agentId: "B",
    });
    const out = await graph.invoke(
      {
        messages: [
          h("h1", "oi"),
          ask("A", "a1", "", "c1"),
          got("A", "c1"),
          ask("A", "a2", "", "c1"),
        ],
      },
      { configurable: { thread_id: "stall" } },
    );
    expect(seen).toHaveLength(1);
    const thread = out.messages as BaseMessage[];
    expect(thread.at(-1)?.content).toBe("Fim.");
    // The repaired step is still A's, and its answered call is untouched.
    expect(stampedAgentId(thread[3] as BaseMessage)).toBe("A");
    expect((thread[3] as AIMessage).tool_calls).toEqual([]);
    expect((thread[1] as AIMessage).tool_calls).toHaveLength(1);
  });

  test("a repaired step with no agent on it gets none", async () => {
    const { model } = scripted([]);
    const graph = buildAgentGraph({
      primary: { provider: "openai", model: "m" },
      model,
      systemPrompt: "P",
      checkpointer: new MemorySaver(),
      agentId: "B",
    });
    const out = await graph.invoke(
      {
        messages: [h("h1", "oi"), ask(null, "a1", "Vou.", "c1"), h("h2", "?")],
      },
      { configurable: { thread_id: "legacy" } },
    );
    const thread = out.messages as BaseMessage[];
    expect((thread[1] as AIMessage).tool_calls).toEqual([]);
    expect(stampedAgentId(thread[1] as BaseMessage)).toBeNull();
    expect(stampedAgentId(thread.at(-1) as BaseMessage)).toBe("B");
  });
});

test("what was sent in a draft's place carries the agent of the draft", async () => {
  const checkpointer = new MemorySaver();
  const config = { configurable: { thread_id: "sent" } };
  const graph = buildThreadStateGraph(checkpointer);
  const produced = [
    h("h1", "oi"),
    // Words an earlier attempt of A left with its call taken out, then B's reply.
    say("A", "a1", "Vou ver."),
    say("B", "b1", "rascunho"),
  ];
  await graph.updateState(config, { messages: produced }, THREAD_STATE_NODE);
  await rememberWhatWasSent({
    checkpointer,
    graphThreadId: "sent",
    produced,
    sent: "enviado",
    logPrefix: "test",
  });
  const last = (
    (await graph.getState(config)).values as { messages: BaseMessage[] }
  ).messages.at(-1) as BaseMessage;
  expect(last.content).toBe("enviado");
  expect(stampedAgentId(last)).toBe("B");
  expect(wasSentInPlace(last)).toBe(true);
});
