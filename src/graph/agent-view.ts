import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import {
  besideCallStamp,
  droppedCallCount,
  isHumanHandback,
  isUndeliveredReplyNote,
  isUnranToolResult,
  otherAgentActedNote,
  otherAgentAttemptNote,
  otherAgentSaidNote,
  otherAgentUntoldNote,
  reportedNoEffect,
  saidInCall,
  stampedAgentId,
  tookTheReply,
  wasSentInPlace,
} from "./markers";
import { contentToText } from "./message-text";
import { QUOTE_MARK } from "./quote";
import { skipReplyRan } from "./silence";
import { markedSensitive, SENSITIVE_KWARG } from "./tools/sensitive";
import { unansweredInputs } from "./unanswered-inputs";

// The history as ONE agent receives it. A thread is one per contact and inbox and holds what every
// agent of the inbox wrote: this takes out the tool calls and results of the others and keeps what
// they said. Read-only: it works on copies, and nothing it does is ever written to the thread, so the
// agent that made a call finds it again. See docs/graph.md, "What one agent receives of another's
// turns".

export interface AgentReader {
  // The agent that reads.
  agentId: string;
  // The inbox's agent: a message with no agent on it is that one's.
  inboxAgentId: string;
}

// The agent of each message, null for what no agent wrote. A step and its results are one unit,
// owned by whoever asked for them, so no pair is ever split. A step with no agent on it is read by
// its results, which a turn that started before the stamp and ended after it left.
function ownersOf(
  messages: readonly BaseMessage[],
  inboxAgentId: string,
): (string | null)[] {
  const owners: (string | null)[] = [];
  let step: string | null = null;
  messages.forEach((m, i) => {
    const type = m.getType();
    if (type === "ai") {
      step = stampedAgentId(m);
      for (let j = i + 1; step === null && j < messages.length; j++) {
        const next = messages[j] as BaseMessage;
        if (next.getType() === "ai") break;
        if (next.getType() === "tool") step = stampedAgentId(next);
      }
      step ??= inboxAgentId;
      owners.push(step);
    } else {
      owners.push(
        type === "tool" ? (step ?? stampedAgentId(m) ?? inboxAgentId) : null,
      );
    }
  });
  return owners;
}

const calledSomething = (m: BaseMessage): boolean =>
  ((m as AIMessage).tool_calls?.length ?? 0) > 0 || droppedCallCount(m) > 0;

// What another agent said in a step, and nothing else of it: no call in any of the forms a provider
// replays, no reasoning (which can quote a result), and no id, since the Responses API takes an item
// id back only beside the reasoning that came with it. The sensitive mark stays, for the trace.
function saidOnly(
  m: BaseMessage,
  quote: string | null,
  said?: string,
): AIMessage {
  const copy = new AIMessage({
    content: said ?? contentToText(m.content),
    additional_kwargs: {
      ...(quote ? { [QUOTE_MARK]: quote } : {}),
      ...(said === undefined && calledSomething(m) ? besideCallStamp() : {}),
    },
  });
  return sameSecrecy(m, copy);
}

const sameSecrecy = <M extends BaseMessage>(from: BaseMessage, copy: M): M =>
  from.additional_kwargs?.[SENSITIVE_KWARG] === true
    ? markedSensitive(copy)
    : copy;

export function agentView(
  messages: BaseMessage[],
  reader: AgentReader,
): BaseMessage[] {
  const owners = ownersOf(messages, reader.inboxAgentId);
  const foreign = owners.map((o) => o !== null && o !== reader.agentId);
  // An inbox with a single agent takes this exit: the same array, not a copy.
  if (!foreign.includes(true)) return messages;

  // With the other agent's failed attempt out of sight, the copies of the input it left stand next
  // to each other again: the later one stays, as for any two attempts with nothing between them.
  // Words with no call beside them ended a turn, so they do stand between two inputs.
  const attempts = new Set(
    unansweredInputs(
      messages.filter(
        (m, i) =>
          !foreign[i] ||
          (m.getType() === "ai" &&
            !calledSomething(m) &&
            contentToText(m.content).trim() !== ""),
      ),
    ).ids,
  );

  const out: BaseMessage[] = [];
  // Where in `out` a failed attempt's words go: ahead of the input it was answering.
  let opening = 0;
  // Whether the calls nearest above the point being read are another agent's.
  let actsAreForeign = false;
  let quote: string | null = null;
  // Another agent's turn left its reply to a call: what its model wrote after that was never sent.
  let closed = false;
  // Ahead of the input it was answering, so the request still ends on that input.
  const noteAhead = (note: BaseMessage) => {
    out.splice(opening, 0, note);
    opening++;
  };
  const untold = untoldActs(messages, foreign);
  messages.forEach((m, i) => {
    const act = untold.get(i);
    see(m, i);
    if (act === undefined) return;
    if (isAttempt(messages, act, foreign, attempts))
      noteAhead(otherAgentUntoldNote());
    else out.push(otherAgentUntoldNote());
  });
  return out;

  function see(m: BaseMessage, i: number): void {
    const type = m.getType();
    if (type === "human") {
      quote = null;
      closed = false;
      if (typeof m.id === "string" && attempts.has(m.id)) {
        opening = out.length;
        return;
      }
      opening = out.length;
      // A note right before the input is read against its neighbours (./history-window.ts).
      while (opening > 0 && isNoteBeforeInput(out[opening - 1] as BaseMessage))
        opening--;
      out.push(
        isUndeliveredReplyNote(m) && actsAreForeign
          ? otherAgentActedNote(m)
          : m,
      );
      return;
    }
    if (type === "tool" && !isUnranToolResult(m))
      actsAreForeign = foreign[i] === true;
    if (!foreign[i]) {
      out.push(m);
      return;
    }
    if (type === "tool") {
      const quoted = m.additional_kwargs?.[QUOTE_MARK];
      if (typeof quoted === "string" && quoted) quote = quoted;
      if (tookTheReply(m)) closed = true;
      for (const said of saidInCall(m)) {
        if (isAttempt(messages, i, foreign, attempts)) {
          noteAhead(sameSecrecy(m, otherAgentSaidNote(said.text)));
          continue;
        }
        out.push(saidOnly(m, said.closing ? quote : null, said.text));
      }
      return;
    }
    if (closed && !wasSentInPlace(m)) return;
    if (contentToText(m.content).trim() === "") return;
    if (isAttempt(messages, i, foreign, attempts)) {
      noteAhead(
        sameSecrecy(m, otherAgentAttemptNote(contentToText(m.content))),
      );
      return;
    }
    out.push(saidOnly(m, quote));
    quote = null;
  }
}

// The turns of other agents that acted and never got to a reply, by the index of the last message before
// the next person speaks, with the index of the act. A turn that finished (its last step calls nothing)
// having said something told the customer, and one that chose silence or a transfer decided what to tell.
// Where the thread has its own note about the lost reply, and it speaks of that act, it is reworded instead.
function untoldActs(
  messages: readonly BaseMessage[],
  foreign: readonly boolean[],
): Map<number, number> {
  const out = new Map<number, number>();
  let act = -1;
  // Whether that act is the nearest one above, the only one a note about a lost reply is reworded for.
  let nearest = false;
  let spoke = false;
  let chosen = false;
  messages.forEach((m, i) => {
    const type = m.getType();
    if (type === "human") {
      act = -1;
      spoke = false;
      chosen = false;
      return;
    }
    if (type === "tool" && !isUnranToolResult(m)) nearest = foreign[i] === true;
    if (foreign[i] && type === "tool") {
      if (saidInCall(m).some((said) => !said.holding)) spoke = true;
      if (skipReplyRan(m) || tookTheReply(m)) chosen = true;
      else if (!isUnranToolResult(m) && !reportedNoEffect(m)) act = i;
    } else if (foreign[i]) {
      if (contentToText(m.content).trim() !== "") spoke = true;
      if (spoke && !calledSomething(m)) act = -1;
    }
    const next = messages[i + 1];
    if (
      act === -1 ||
      chosen ||
      (next !== undefined && next.getType() !== "human")
    )
      return;
    if (next === undefined || !isUndeliveredReplyNote(next) || !nearest)
      out.set(i, act);
  });
  return out;
}

const isNoteBeforeInput = (m: BaseMessage): boolean =>
  isHumanHandback(m) || isUndeliveredReplyNote(m);

// Whether another agent's words belong to an attempt at an input this reader answers: nothing after
// them but its own steps, or nothing at all, before the next person speaks. Left where they are, they
// would be the last thing said before the reader's reply, and a request ending on them asks nothing.
// The same holds when the next message is a later copy of that very input.
function isAttempt(
  messages: readonly BaseMessage[],
  at: number,
  foreign: readonly boolean[],
  attempts: ReadonlySet<string>,
): boolean {
  for (let i = at + 1; i < messages.length; i++) {
    const m = messages[i] as BaseMessage;
    if (m.getType() === "human") {
      for (let j = at - 1; j >= 0; j--) {
        const input = messages[j] as BaseMessage;
        if (input.getType() === "human")
          return typeof input.id === "string" && attempts.has(input.id);
      }
      return false;
    }
    if (m.getType() === "ai" && !foreign[i]) return true;
  }
  return true;
}

// The thread a turn left, as the agent that ran it receives it: what a caller reads to decide or send
// something of that turn. An attempt another agent made at the same input is not the turn's own.
export function ownTurnView(
  messages: BaseMessage[],
  agentId: bigint,
): BaseMessage[] {
  const id = String(agentId);
  return agentView(messages, { agentId: id, inboxAgentId: id });
}
