import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";

// The system markers that ride INSIDE messages of the graph memory thread, in a near-leaf module
// (messages only, no Prisma, no tenancy) because the code deciding where an attendance begins and
// ends (src/modules/memory/cut.ts) is a pure function over messages and must stay one. Markers are
// messages, not SystemMessages: the agent node drops every system message before the model call
// (src/graph/graph.ts), since some providers reject a second one. Recognized by METADATA and written
// only here: the text rides in the content for the model, but a customer can type a tag (the repo is
// public), and a message taken for the memory head is REPLACED by the rendered head without ever
// being summarized. Metadata cannot be typed into a chat.

const MARKER_KWARG = "fazerMarker";
type SystemMarker =
  | "divider"
  | "memory_head"
  | "nudge"
  | "human_agent"
  | "human_handback"
  | "undelivered_reply"
  | "other_agent"
  | "undelivered_proactive"
  | "called_off"
  | "turn_review_veto"
  | "turn_review_held"
  | "set_aside"
  | "proactive_record";

// A message's type, read like `msgType` (./trace.ts): one rebuilt from a checkpoint may carry only
// `_getType`. Every reader of tool results here uses it, so a pairing and the predicate it feeds
// never disagree about the same message.
function typeOf(m: BaseMessage | undefined): string {
  const t = m as
    | { getType?: () => string; _getType?: () => string }
    | undefined;
  return t?.getType?.() ?? t?._getType?.() ?? "";
}

function hasMarker(message: BaseMessage, marker: SystemMarker): boolean {
  return message.additional_kwargs?.[MARKER_KWARG] === marker;
}

// Whether the message is one of the system's own, whichever marker it carries.
export function isSystemMarker(message: BaseMessage): boolean {
  return typeof message.additional_kwargs?.[MARKER_KWARG] === "string";
}

// Which attendance a message belongs to, stamped on the message itself; this is what the cut reads,
// not the divider. A divider is one message someone must decide to write, place right and keep (an
// earlier-started invoke erases it on save, and the marker row advances independently of it), and a
// boundary the cut cannot find silently merges two attendances into one summary. A stamp is written
// with its message, and an invoke restoring an older channel restores the stamps too. Assistant
// replies are NOT stamped (the graph builds them), which is why the cut asks where the CURRENT
// attendance starts. Inert on the wire: the OpenAI, Google and Anthropic adapters read only known
// keys from additional_kwargs.
const CONVERSATION_KWARG = "fazerConversationId";

export function conversationStamp(
  conversationId: number,
): Record<string, unknown> {
  return { [CONVERSATION_KWARG]: conversationId };
}

export function stampedConversationId(message: BaseMessage): number | null {
  const raw = message.additional_kwargs?.[CONVERSATION_KWARG];
  return typeof raw === "number" ? raw : null;
}

// The agent that wrote an assistant message, made its calls or got a tool result: the one the turn
// started with, whoever answers the inbox when it ends (src/graph/graph.ts). A message without it is
// the inbox's agent's (./agent-view.ts). A string, since the id is a bigint. Inert on the wire, like
// the stamp above.
const AGENT_KWARG = "fazerAgentId";

export function agentStamp(agentId: string): Record<string, unknown> {
  return { [AGENT_KWARG]: agentId };
}

export function stampedAgentId(message: BaseMessage): string | null {
  const raw = message.additional_kwargs?.[AGENT_KWARG];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

// In place, as the other marks of a message the graph just built.
export function markedByAgent<M extends BaseMessage>(
  message: M,
  agentId: string,
): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    ...agentStamp(agentId),
  };
  return message;
}

// What a call said to the customer in this conversation, kept on its result: a holding message, a
// caption, the closing line of a transfer. The thread has those words only inside the call, which
// another agent does not receive (./agent-view.ts). The text is what went out, after the checks, and
// a send that did not land leaves nothing. `closing`: it was the turn's reply, so nothing the
// model wrote after it was sent. Inert on the wire, like the stamps above.
export interface SaidInCall {
  text: string;
  closing?: true;
  // It only asked the customer to wait: what came of the call is still to be told.
  holding?: true;
}
const SAID_KWARG = "fazerSaid";

export function saidInCall(message: BaseMessage): SaidInCall[] {
  const raw = message.additional_kwargs?.[SAID_KWARG];
  return Array.isArray(raw) ? (raw as SaidInCall[]) : [];
}

export function markedSaid<M extends BaseMessage>(
  message: M,
  said: readonly SaidInCall[],
): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [SAID_KWARG]: [...saidInCall(message), ...said],
  };
  return message;
}

// A transfer that decided what the customer reads: its own line, or nothing. What the turn's model wrote
// after it was never sent, also when the line itself did not go out. Inert on the wire too.
const TOOK_REPLY_KWARG = "fazerTookReply";
export function markedTookReply<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [TOOK_REPLY_KWARG]: true,
  };
  return message;
}
export const tookTheReply = (message: BaseMessage): boolean =>
  message.additional_kwargs?.[TOOK_REPLY_KWARG] === true;

// The text a check or the channel's rule stood in the draft's place, which is what the customer received
// (./refused-turn.ts, `rememberWhatWasSent`). After a closing line it is the one text of the turn that
// did go out. Inert on the wire, like the stamps above.
const SENT_IN_PLACE_KWARG = "fazerSentInPlace";

export function sentInPlace(content: string, id: string): AIMessage {
  return new AIMessage({
    content,
    id,
    additional_kwargs: { [SENT_IN_PLACE_KWARG]: true },
  });
}

export function wasSentInPlace(message: BaseMessage): boolean {
  return message.additional_kwargs?.[SENT_IN_PLACE_KWARG] === true;
}

// On the copy another agent reads of a step whose calls were left out: the text stood beside a call, so
// nothing proves the customer received it, as `contextWindow` holds for a step with its calls.
const BESIDE_CALL_KWARG = "fazerBesideCall";

export function besideCallStamp(): Record<string, unknown> {
  return { [BESIDE_CALL_KWARG]: true };
}

export function wasBesideCall(message: BaseMessage): boolean {
  return message.additional_kwargs?.[BESIDE_CALL_KWARG] === true;
}

// When a message was sent, stamped on it as the instant Chatwoot recorded. The model sees it rendered
// at call time (./history-dates.ts), never in `content`, where the summarizer and playground would
// quote it as the customer's words. Absent is not "now": a message whose instant we never had (an
// older message, a system event, an assistant reply) carries no date and is shown without one.
const SENT_AT_KWARG = "fazerSentAt";

export function sentAtStamp(
  at: Date | null | undefined,
): Record<string, unknown> {
  return at instanceof Date && Number.isFinite(at.getTime())
    ? { [SENT_AT_KWARG]: at.toISOString() }
    : {};
}

export function stampedSentAt(message: BaseMessage): Date | null {
  const raw = message.additional_kwargs?.[SENT_AT_KWARG];
  if (typeof raw !== "string") return null;
  const at = new Date(raw);
  return Number.isFinite(at.getTime()) ? at : null;
}

// When the customer's burst behind a coalesced turn STARTED: its oldest member. The sent-at stamp is
// the newest, which is what the age variable reads; where an attendance begins is the other end.
// Absent on a turn of one message, where the two are the same instant.
const BURST_START_KWARG = "fazerBurstStartedAt";

export function burstStartStamp(
  at: Date | null | undefined,
): Record<string, unknown> {
  return at instanceof Date && Number.isFinite(at.getTime())
    ? { [BURST_START_KWARG]: at.toISOString() }
    : {};
}

export function stampedBurstStart(message: BaseMessage): Date | null {
  const raw = message.additional_kwargs?.[BURST_START_KWARG];
  if (typeof raw !== "string") return null;
  const at = new Date(raw);
  return Number.isFinite(at.getTime()) ? at : null;
}

// What produced a turn's input: the Chatwoot message a reactive turn answers (the burst watermark on
// a flush) or the occasion a nudge is for. A retry of the same job carries the same value and a
// different input never does, so it is what tells a retry's copy from a second message with the same
// words.
const SOURCE_KWARG = "fazerSource";

export function sourceStamp(
  source: string | null | undefined,
): Record<string, unknown> {
  return typeof source === "string" && source.length > 0
    ? { [SOURCE_KWARG]: source }
    : {};
}

export function stampedSource(message: BaseMessage): string | null {
  const raw = message.additional_kwargs?.[SOURCE_KWARG];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

// Every Chatwoot message whose words a reactive turn's input carries: the one message on the direct
// path, the members of the burst on a flush, never a voice note still waiting on its transcription.
// The source stamp names only the newest, and a reply that reads this input later answers all of
// them. Written even when empty, so the source fallback below cannot bring back an excluded one.
const MESSAGE_IDS_KWARG = "fazerMessageIds";

export function messageIdsStamp(
  ids: readonly number[],
): Record<string, unknown> {
  return { [MESSAGE_IDS_KWARG]: [...ids] };
}

// The stamp above. An input written without it answers nothing here: its source stamp names the
// message, not whether the model had its words (a voice note awaiting STT was stamped the same way).
export function stampedMessageIds(message: BaseMessage): number[] {
  const raw = message.additional_kwargs?.[MESSAGE_IDS_KWARG];
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is number => Number.isInteger(id));
}

// What of a customer message can still arrive on a later delivery of the same id: a voice note's
// words, and what the vision pass reads from its files (images and documents, one part, since the
// pass picks the kind from the downloaded file and not from Chatwoot's type). The caption, the
// subject and a pin come with the message and are never late.
export type LatePart = "audio" | "files";

const LATE_PARTS: readonly LatePart[] = ["audio", "files"];

// Which messages a thread message holds only in part, and which parts it lacks: written on a turn's
// input beside the message-ids stamp (a voice note still waiting on its words is there as a
// placeholder) and on every ingestion append. Absent means the message, where named, is held whole,
// which is also how every message written before this stamp reads.
const PENDING_PARTS_KWARG = "fazerPendingParts";

export function pendingPartsStamp(
  pending: Readonly<Record<number, readonly LatePart[]>>,
): Record<string, unknown> {
  const entries = Object.entries(pending).filter(
    ([, parts]) => parts.length > 0,
  );
  if (entries.length === 0) return {};
  return {
    [PENDING_PARTS_KWARG]: Object.fromEntries(
      entries.map(([id, parts]) => [id, [...parts]]),
    ),
  };
}

// The stamp above, read back. An unreadable entry is dropped rather than guessed.
export function stampedPendingParts(
  message: BaseMessage,
): Map<number, LatePart[]> {
  const raw = message.additional_kwargs?.[PENDING_PARTS_KWARG];
  const out = new Map<number, LatePart[]>();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, parts] of Object.entries(raw as Record<string, unknown>)) {
    const id = Number(key);
    if (!Number.isInteger(id) || !Array.isArray(parts)) continue;
    out.set(
      id,
      parts.filter((p): p is LatePart => LATE_PARTS.includes(p as LatePart)),
    );
  }
  return out;
}

// Which attendance the thread is on: the last stamped message's, not "any message stamped with X". A
// conversation can be REOPENED after another ran on this thread (an operator picking an old one back
// up, a human agent replying in it), so an earlier stamp says nothing about where the thread is now.
export function lastStampedConversationId(
  messages: BaseMessage[],
): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined) continue;
    const stamp = stampedConversationId(m);
    if (stamp !== null) return stamp;
  }
  return null;
}

// Marks the untrusted-data boundary in a rendered nudge. Also a reliable signal that a persisted
// human turn is actually a proactive nudge (renderNudge always emits it; sanitizeFreeText strips it
// from untrusted input so it can't be forged) — the playground session rebuild relies on this.
export const DATA_FENCE = "⟦external-data⟧";

// Folded into the first human turn of a NEW conversation when the contact-inbox thread already
// carries memory from a prior one. Written by both the reactive turn (src/graph/runtime.ts) and the
// silent-message ingestion (src/graph/ingest.ts): the first as its own message, the second prepended
// to the customer's text, which is why the factory takes the trailing text.
export const CONVERSATION_DIVIDER =
  "(Contexto do sistema: início de uma nova conversa com este mesmo contato. As mensagens anteriores são de atendimentos passados; não presuma que o assunto continua, trate isto como um novo atendimento.)";

// The compacted memory of already-closed attendances, rendered from attendance_summaries and kept as
// the FIRST message of the thread. Recognizing it matters as much as writing it: the head is rebuilt
// from the rows on every compaction, so it must never be fed back to the summarizer, or a summary
// would be re-summarized forever.
export const MEMORY_HEAD_OPEN = "<atendimentos-anteriores>";
export const MEMORY_HEAD_CLOSE = "</atendimentos-anteriores>";

// The divider is PROMPT CONTENT: it tells the model a new attendance started. It is not what the cut
// reads (see conversationStamp above), so losing one costs a hint in one prompt, never a boundary.
export function conversationDividerMessage(
  conversationId: number,
  trailingText?: string,
  id?: string,
  sentAt?: Date | null,
): HumanMessage {
  return new HumanMessage({
    ...(id ? { id } : {}),
    content: trailingText
      ? `${CONVERSATION_DIVIDER}\n\n${trailingText}`
      : CONVERSATION_DIVIDER,
    additional_kwargs: {
      [MARKER_KWARG]: "divider" satisfies SystemMarker,
      ...conversationStamp(conversationId),
      // NOTE: only when it carries the customer's words: a bare divider is ours, and was never sent.
      ...(trailingText ? sentAtStamp(sentAt) : {}),
    },
  });
}

// Whether the attendance this head replaced ended owing a hand-back. Compaction takes with it the
// handoff's tool result and the human agent's messages, and a conversation RESOLVED while a person
// held it is exactly that case, so without this the next turn would find no evidence and the agent
// would stay silent. Metadata, not prose: the summary text is model-written. It rides on the head,
// not as a note of its own, because the note is a claim about NOW that only a turn under its
// ownership guard may make; this says only what the summarized stretch ended in.
const HANDOFF_OPEN_KWARG = "fazerHandoffOpen";

// `id` reuses the id of the message the head replaces, which is what keeps it at the front of the
// channel (the reducer replaces a same-id message in place and appends an unknown-id one at the end).
export function memoryHeadMessage(
  content: string,
  id?: string,
  endedInHumanAttendance = false,
): HumanMessage {
  return new HumanMessage({
    ...(id ? { id } : {}),
    content,
    additional_kwargs: {
      [MARKER_KWARG]: "memory_head" satisfies SystemMarker,
      ...(endedInHumanAttendance ? { [HANDOFF_OPEN_KWARG]: true } : {}),
    },
  });
}

export function endedInHumanAttendance(message: BaseMessage): boolean {
  return message.additional_kwargs?.[HANDOFF_OPEN_KWARG] === true;
}

// A proactive nudge enters the thread as a HUMAN turn (a SystemMessage would make strict providers
// reject the call), so without its marker the operator's guidance and an untrusted event payload
// would read, and be summarized, as the contact's words. Stamped like every message we write: a nudge
// can be the FIRST activity of a new attendance, and an unstamped one leaves the cut reading the
// previous attendance as current, summarizing the nudge and its reply away. The conversation is
// required so no writer can forget it.
export function nudgeMessage(
  content: string,
  conversationId: number,
  source?: string,
  id?: string,
): HumanMessage {
  return new HumanMessage({
    ...(id === undefined ? {} : { id }),
    content,
    additional_kwargs: {
      [MARKER_KWARG]: "nudge" satisfies SystemMarker,
      ...conversationStamp(conversationId),
      ...sourceStamp(source),
    },
  });
}

// THE SEND RECORD OF A PROACTIVE MESSAGE (../modules/proactive-messages/record.ts): an automatic
// message the business system sent the customer, written into the agent's thread so the next turn
// knows what the customer is answering. Our words about someone else's send, so it carries a marker
// like the attendant's note does, and the conversation it went out on (NULL claims no attendance, as
// for an ingested message). `answerUntil` is when a reply stops counting as an answer to it, which
// the memory compaction reads to keep the record while that window is open.
const PROACTIVE_RECORD_KWARG = "fazerProactiveRecord";

export function proactiveRecordMessage(
  conversationId: number | null,
  text: string,
  record: { dispatchId: string; answerUntil: Date | null; tap?: boolean },
  id?: string,
  sentAt?: Date | null,
): HumanMessage {
  return new HumanMessage({
    ...(id ? { id } : {}),
    content: text,
    additional_kwargs: {
      [MARKER_KWARG]: "proactive_record" satisfies SystemMarker,
      [PROACTIVE_RECORD_KWARG]: {
        dispatchId: record.dispatchId,
        answerUntil: record.answerUntil?.toISOString() ?? null,
        ...(record.tap === true ? { tap: true } : {}),
      },
      ...(conversationId === null ? {} : conversationStamp(conversationId)),
      ...sentAtStamp(sentAt),
    },
  });
}

export function isProactiveRecord(message: BaseMessage): boolean {
  return hasMarker(message, "proactive_record");
}

// The dispatch a send record answers for. Null for any other message.
export function proactiveRecordDispatch(message: BaseMessage): string | null {
  if (!isProactiveRecord(message)) return null;
  const bag = message.additional_kwargs?.[PROACTIVE_RECORD_KWARG] as
    | { dispatchId?: unknown }
    | undefined;
  return typeof bag?.dispatchId === "string" ? bag.dispatchId : null;
}

// The send record of a message the channel refused, in the place of the one that said it was received:
// the same id, attendance and date, with the new text and no answer window. Null when `message` is not
// that dispatch's send record: the record of a tap on it is not.
export function refusedProactiveRecord(
  message: BaseMessage,
  dispatchId: string,
  text: string,
): HumanMessage | null {
  if (!isProactiveRecord(message)) return null;
  const bag = message.additional_kwargs?.[PROACTIVE_RECORD_KWARG] as
    | { dispatchId?: unknown; tap?: unknown }
    | undefined;
  if (bag?.dispatchId !== dispatchId || bag.tap === true) return null;
  return new HumanMessage({
    ...(message.id === undefined ? {} : { id: message.id }),
    content: text,
    additional_kwargs: {
      ...message.additional_kwargs,
      [PROACTIVE_RECORD_KWARG]: { dispatchId, answerUntil: null },
    },
  });
}

// Whether a send record still answers for its dispatch at `now`: its window has not closed. A record
// with no readable window is not kept, so a damaged stamp can never pin a message forever.
export function proactiveRecordOpen(message: BaseMessage, now: Date): boolean {
  if (!isProactiveRecord(message)) return false;
  const bag = message.additional_kwargs?.[PROACTIVE_RECORD_KWARG] as
    | { answerUntil?: unknown }
    | undefined;
  const until =
    typeof bag?.answerUntil === "string" ? Date.parse(bag.answerUntil) : NaN;
  return Number.isFinite(until) && until > now.getTime();
}

// The playground's simulated follow-up carries the same marker, unstamped: a session belongs to no
// conversation, and without the marker its directive would read as something the customer wrote.
export function playgroundNudgeMarker(): Record<string, unknown> {
  return { [MARKER_KWARG]: "nudge" satisfies SystemMarker };
}

// A message a HUMAN AGENT sent the customer while the bot was silent. It rides as a HumanMessage (a
// system role is dropped before the model call), so this note is what keeps the model and the
// summarizer from reading the operator's words as the CONTACT's. The note is a short constant with no
// attendant NAME: it is prepended to every attendant message in every prompt until compaction, so its
// length recurs (unlike the divider's), a name would cost more for no decision it changes, and a
// constant lets the transcript trim it by exact match (../modules/memory/summarize.ts).
export const HUMAN_AGENT_NOTE =
  "(Contexto do sistema: mensagem enviada ao cliente por um atendente humano da equipe.)";

// `conversationId` is NULLABLE, and null is not "unknown": it says this message must not claim an
// attendance. The cut (../modules/memory/cut.ts) reads the stamp to decide which attendance is open,
// so a stamp for a conversation the thread already left redefines the open one (see ./ingest.ts).
export function humanAgentMessage(
  conversationId: number | null,
  text: string,
  id?: string,
  sentAt?: Date | null,
): HumanMessage {
  return new HumanMessage({
    ...(id ? { id } : {}),
    content: `${HUMAN_AGENT_NOTE}\n\n${text}`,
    additional_kwargs: {
      [MARKER_KWARG]: "human_agent" satisfies SystemMarker,
      ...(conversationId === null ? {} : conversationStamp(conversationId)),
      ...sentAtStamp(sentAt),
    },
  });
}

// The end of the human stretch. The thread records a transfer and a person answering but not the
// conversation coming back, so a prompt like "após transferir, não responda mais" would keep applying
// forever, and models then either go silent or send the silence to the customer as text. It states a
// fact and orders nothing: telling the model it is "responsible for replying from here" would have
// the product overrule the operator's own prompt. The operator's rule stays in force; the model
// learns that the condition it hangs on has stopped being true.
export const HUMAN_HANDBACK_NOTE =
  "(Contexto do sistema: o atendimento humano terminou e a conversa voltou para o agente virtual.)";

// Stamped like every other message we write, and for the reason `nudgeMessage` states: this can be
// the first thing written in a new attendance (a hand-back that lands before the customer speaks
// again), and an unstamped one leaves the cut reading the previous attendance as still current.
export function humanHandbackMessage(conversationId: number): HumanMessage {
  return new HumanMessage({
    content: HUMAN_HANDBACK_NOTE,
    additional_kwargs: {
      [MARKER_KWARG]: "human_handback" satisfies SystemMarker,
      ...conversationStamp(conversationId),
    },
  });
}

export function isHumanHandback(message: BaseMessage): boolean {
  return hasMarker(message, "human_handback");
}

// What stands where a superseded turn's unsent reply was, when that turn ACTED first.
// The act stays in the thread, so the next turn reads a booking that happened, and without this it
// reads one that was confirmed: nothing between the result and the newer message says the
// confirmation never left. A fact, like the hand-back note, and no order: what to say about it is
// the operator's prompt and the model's call.
export const UNDELIVERED_REPLY_NOTE =
  "(Contexto do sistema: a resposta às ações acima não chegou ao cliente, porque uma mensagem nova dele chegou antes do envio. O cliente ainda não sabe o resultado dessas ações.)";

export function undeliveredReplyNote(
  conversationId: number,
  id?: string,
): HumanMessage {
  return new HumanMessage({
    content: UNDELIVERED_REPLY_NOTE,
    ...(id !== undefined ? { id } : {}),
    additional_kwargs: {
      [MARKER_KWARG]: "undelivered_reply" satisfies SystemMarker,
      ...conversationStamp(conversationId),
    },
  });
}

export function isUndeliveredReplyNote(message: BaseMessage): boolean {
  return hasMarker(message, "undelivered_reply");
}

// The notes an agent reads about another agent of the same inbox. Built as the history is read
// (./agent-view.ts) and never stored: the agent they speak of reads the thread as it is.
//
// The note above, for an agent that does not see the actions it points to.
export const OTHER_AGENT_ACTED_NOTE =
  "(Contexto do sistema: outro agente desta conversa executou ações neste ponto, que não aparecem aqui, e a resposta sobre elas não chegou ao cliente, porque uma mensagem nova dele chegou antes do envio. O cliente ainda não sabe o resultado dessas ações.)";

export function otherAgentActedNote(note: BaseMessage): HumanMessage {
  return new HumanMessage({
    ...(note.id === undefined ? {} : { id: note.id }),
    content: OTHER_AGENT_ACTED_NOTE,
    additional_kwargs: {
      ...note.additional_kwargs,
      [MARKER_KWARG]: "other_agent" satisfies SystemMarker,
    },
  });
}

// What another agent wrote while it tried to answer the message this one is answering now.
export const OTHER_AGENT_ATTEMPT_NOTE =
  "(Contexto do sistema: outro agente desta conversa escreveu o texto abaixo ao tentar responder à mensagem seguinte. O cliente pode não ter recebido esse texto.)";

export function otherAgentAttemptNote(text: string): HumanMessage {
  return new HumanMessage({
    content: `${OTHER_AGENT_ATTEMPT_NOTE}\n\n${text}`,
    additional_kwargs: {
      [MARKER_KWARG]: "other_agent" satisfies SystemMarker,
    },
  });
}

// What another agent did send while it tried to answer that message: a holding message, a caption.
export const OTHER_AGENT_SAID_NOTE =
  "(Contexto do sistema: outro agente desta conversa enviou o texto abaixo ao cliente ao tentar responder à mensagem seguinte.)";

export function otherAgentSaidNote(text: string): HumanMessage {
  return new HumanMessage({
    content: `${OTHER_AGENT_SAID_NOTE}\n\n${text}`,
    additional_kwargs: {
      [MARKER_KWARG]: "other_agent" satisfies SystemMarker,
    },
  });
}

// Actions of another agent whose turn ended with nothing written after them: it failed, or the process
// died, and no note of its own says so. Without this the reader has no sign they were done, and does
// them again. True wherever it stands, ahead of the input or where the turn ended.
export const OTHER_AGENT_UNTOLD_NOTE =
  "(Contexto do sistema: outro agente desta conversa já executou ações que não aparecem aqui, e o cliente pode ainda não saber o resultado delas.)";

export function otherAgentUntoldNote(): HumanMessage {
  return new HumanMessage({
    content: OTHER_AGENT_UNTOLD_NOTE,
    additional_kwargs: {
      [MARKER_KWARG]: "other_agent" satisfies SystemMarker,
    },
  });
}

export function isOtherAgentNote(message: BaseMessage): boolean {
  return hasMarker(message, "other_agent");
}

// What stands where a proactive turn's draft was, when the draft became a private note instead of
// a message: outside the 24h window with no usable template, or with a person holding the
// conversation. The customer never read it, and the next turn must not build on it as said; the
// draft rides along so the intent is not lost.
export const UNDELIVERED_PROACTIVE_NOTE_HEAD =
  "(Contexto do sistema: esta mensagem proativa não chegou ao cliente";

export type UndeliveredProactiveReason = "window" | "held";
const UNDELIVERED_REASON_KWARG = "fazerUndeliveredReason";

export function undeliveredProactiveNote(
  conversationId: number,
  id: string,
  reason: UndeliveredProactiveReason,
  draft: string,
): HumanMessage {
  const why =
    reason === "window"
      ? "a janela de 24h do WhatsApp estava fechada e não havia template para enviar"
      : "uma pessoa da equipe está com a conversa";
  return new HumanMessage({
    content: `${UNDELIVERED_PROACTIVE_NOTE_HEAD}, porque ${why}; ficou como nota interna para a equipe. O cliente não a leu. O que ela diria: "${draft}")`,
    id,
    additional_kwargs: {
      [MARKER_KWARG]: "undelivered_proactive" satisfies SystemMarker,
      [UNDELIVERED_REASON_KWARG]: reason,
      ...conversationStamp(conversationId),
    },
  });
}

export function isUndeliveredProactiveNote(message: BaseMessage): boolean {
  return hasMarker(message, "undelivered_proactive");
}

// The note says a person holds the conversation, which is the evidence `owesHandbackNote` reads:
// when the person hands it back without writing, the next turn still needs the hand-back note.
export function isHeldProactiveNote(message: BaseMessage): boolean {
  return (
    isUndeliveredProactiveNote(message) &&
    message.additional_kwargs?.[UNDELIVERED_REASON_KWARG] === "held"
  );
}

export function isConversationDivider(message: BaseMessage): boolean {
  return hasMarker(message, "divider");
}

export function isMemoryHead(message: BaseMessage): boolean {
  return hasMarker(message, "memory_head");
}

export function isNudgeTurn(message: BaseMessage): boolean {
  return hasMarker(message, "nudge");
}

export function isHumanAgentTurn(message: BaseMessage): boolean {
  return hasMarker(message, "human_agent");
}

// How many calls the dangling-call repair took out of an assistant message (src/graph/graph.ts).
// The repaired message no longer shows them, and the silence rules read a batch off its calls: a
// `skip_reply` that ran beside a call that never did was a PARALLEL decision, and read as a lone one
// it would blank the answer the next round writes. Inert on the wire, like the stamps above.
const DROPPED_CALLS_KWARG = "fazerDroppedCalls";

export function droppedCallsStamp(
  message: BaseMessage,
  dropped: number,
): Record<string, unknown> {
  return { [DROPPED_CALLS_KWARG]: droppedCallCount(message) + dropped };
}

export function droppedCallCount(message: BaseMessage | undefined): number {
  const raw = message?.additional_kwargs?.[DROPPED_CALLS_KWARG];
  return typeof raw === "number" ? raw : 0;
}

// What a tool call gets back when the turn was called off while it was in flight. The text is for the
// model; the MARKER is for us: a rollback must know nothing ran, and cannot ask the tool's name (the
// caller's to choose; `toolDefinitionCreateSchema` reserves no native ones) or the content (a tool may
// return this sentence itself). Only the graph writes the marker. It does not name `/reset`, since a
// retired job withdraws a turn the same way, and a guessed cause would be wrong for half the callers.
export const CALLED_OFF_TOOL_RESULT =
  "Not executed: this turn was cancelled while the call was in flight.";

export function calledOffToolResult(call: {
  id?: string;
  name: string;
}): ToolMessage {
  return new ToolMessage({
    tool_call_id: call.id ?? "",
    name: call.name,
    content: CALLED_OFF_TOOL_RESULT,
    additional_kwargs: { [MARKER_KWARG]: "called_off" },
  });
}

export function isCalledOffToolResult(message: BaseMessage): boolean {
  return typeOf(message) === "tool" && hasMarker(message, "called_off");
}

// What a write call gets back when the turn review flags it: the reviewer's note for the model, and
// the MARKER for the side-effect accounting (./refused-turn.ts), which counts the call as never run.
// The answer to a call the graph set aside without running it: a handoff beside a close
// (./contradicted-handoff.ts) or a call a grounding rewrite may not make (./revision-calls.ts).
export function setAsideToolResult(
  call: { id?: string; name: string },
  content: string,
): ToolMessage {
  return new ToolMessage({
    tool_call_id: call.id ?? "",
    name: call.name,
    content,
    status: "error",
    additional_kwargs: { [MARKER_KWARG]: "set_aside" },
  });
}

// The same marker on a result some other boundary wrote for a call it refused before running it
// (a precondition, a tool the set lacks, arguments its schema rejects), so a reader of the record
// does not take it for a call that ran and failed.
export function markedSetAside<T extends BaseMessage>(message: T): T {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [MARKER_KWARG]: "set_aside",
  };
  return message;
}

// A call that ran and reported, on its own config (fence-report.ts), that it did not do what it was
// asked: a fence or a precondition refused it, or the write changed nothing. To the model that is an
// ordinary result, so the fact is kept beside it, for a reader that asks whether a tool really acted
// (a turn-review rule's `unlessTools`). A key of its own: the call did run, so none of the readers
// of the markers above may take it for a call set aside.
const NO_EFFECT_KWARG = "fazerNoEffect";
export function markedNoEffect<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [NO_EFFECT_KWARG]: true,
  };
  return message;
}
export const reportedNoEffect = (message: BaseMessage): boolean =>
  message.additional_kwargs?.[NO_EFFECT_KWARG] === true;

// A call handed back to the model to be made again with what its result gives (a write over text the
// model was shown cut, answered with the whole text). It did nothing, and it is not one of the turn's
// tool calls: counted, it would spend the budget the call it asks for needs, and an agent allowed one
// call could never make it. Bounded by the tool that hands it back, which does so once per turn.
const HANDED_BACK_KWARG = "fazerHandedBack";
export function markedHandedBack<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [HANDED_BACK_KWARG]: true,
  };
  return message;
}
export const wasHandedBack = (message: BaseMessage): boolean =>
  message.additional_kwargs?.[HANDED_BACK_KWARG] === true;

// A call whose response met the condition its operator declared for "this call acted" (an HTTP
// tool's `actedWhen`): the only proof an operator's tool gives a turn review rule
// (docs/turn-review.md, "What excuses a rule").
const DECLARED_ACTED_KWARG = "fazerDeclaredActed";
export function markedDeclaredActed<M extends BaseMessage>(
  message: M,
  ref: string,
): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [DECLARED_ACTED_KWARG]: ref,
  };
  return message;
}
// The ref of the tool that declared it acted (`http:<id>`), or null.
export const reportedDeclaredActed = (message: BaseMessage): string | null => {
  const v = message.additional_kwargs?.[DECLARED_ACTED_KWARG];
  return typeof v === "string" ? v : null;
};

export function turnReviewVetoToolResult(
  call: { id?: string; name: string },
  note: string,
): ToolMessage {
  return new ToolMessage({
    tool_call_id: call.id ?? "",
    name: call.name,
    content: note,
    status: "error",
    additional_kwargs: { [MARKER_KWARG]: "turn_review_veto" },
  });
}

// What every call of a batch gets back when the turn review stopped it: a review held
// (`onFailure: "hold"`), or a call still flagged past the attempts. Nothing ran, and the turn is NOT
// called off: the caller still owns the conversation and applies the review's decision, so this
// marker must never read as `called_off`, whose callers exit before it.
export const TURN_REVIEW_HELD_TOOL_RESULT =
  "Not executed: the turn review stopped this step, and the turn ends here.";

export function turnReviewHeldToolResult(call: {
  id?: string;
  name: string;
}): ToolMessage {
  return new ToolMessage({
    tool_call_id: call.id ?? "",
    name: call.name,
    content: TURN_REVIEW_HELD_TOOL_RESULT,
    // An error like the veto: a refused read must not read as a source that answered.
    status: "error",
    additional_kwargs: { [MARKER_KWARG]: "turn_review_held" },
  });
}

// Whether a tool result is the turn review keeping its call from running: a veto, or a held batch.
// Every reader that decides something from a call (silence, recovery, what the turn did, evidence)
// reads such a call as one that never happened.
export function isTurnReviewRefusal(message: BaseMessage): boolean {
  return (
    typeOf(message) === "tool" &&
    (hasMarker(message, "turn_review_veto") ||
      hasMarker(message, "turn_review_held"))
  );
}

// Each tool call of a slice with the result that answers it: by id, or, for a call a provider sent
// with no id (its result then carries `""`), by name among the id-less results. Results are taken
// one by one from their own batch in call order, so a sibling with a result of its own, or a second
// call repeating an id, is never handed one already paired. The one pairing every reader of call
// outcomes uses.
export function pairedResults(
  slice: readonly BaseMessage[],
): Map<ToolCallLike, ToolMessage> {
  const out = new Map<ToolCallLike, ToolMessage>();
  slice.forEach((m, i) => {
    if (typeOf(m) !== "ai") return;
    const results: ToolMessage[] = [];
    for (let j = i + 1; typeOf(slice[j]) === "tool"; j++)
      results.push(slice[j] as ToolMessage);
    const calls =
      (m as unknown as { tool_calls?: ToolCallLike[] }).tool_calls ?? [];
    for (const c of calls) {
      const k = results.findIndex((r) =>
        c.id ? r.tool_call_id === c.id : !r.tool_call_id && r.name === c.name,
      );
      if (k >= 0) out.set(c, results.splice(k, 1)[0] as ToolMessage);
    }
  });
  return out;
}

type ToolCallLike = { id?: string; name: string; args?: unknown };

// The calls of a slice the turn review kept from running (`isTurnReviewRefusal`).
export function callsRefusedByReview(
  slice: readonly BaseMessage[],
): Set<ToolCallLike> {
  const out = new Set<ToolCallLike>();
  for (const [c, r] of pairedResults(slice))
    if (isTurnReviewRefusal(r)) out.add(c);
  return out;
}

// The tag a turn-review rule's note travels in, inside the veto that answers a refused call. Only
// the gate writes it (the operator's and the reviewer's text are escaped), so a veto that carries it
// is a rule saying the customer is still owed a reply.
export const TURN_RULE_NOTE_TAG = "orientacao_do_operador";
// A refused REPLY leaves no tool result, and the thread never holds the refused draft. What the
// thread keeps of it is the redo, when that one calls a tool and so stays in the thread: marked
// here, it says the same thing a rule's veto does.
const RULE_REDO_KWARG = "fazerRuleRedo";
export function markedRuleRedo<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [RULE_REDO_KWARG]: true,
  };
  return message;
}
// A draft written beside a call that was held back for carrying JSON stays in the
// thread as its call alone, marked here: it was the latest thing the model wrote, so a recovery
// stops at it instead of reaching an older draft no review saw.
const JSON_HELD_KWARG = "fazerJsonHeld";
export function markedJsonHeld<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [JSON_HELD_KWARG]: true,
  };
  return message;
}
export function isJsonHeld(message: BaseMessage): boolean {
  return message.additional_kwargs?.[JSON_HELD_KWARG] === true;
}
export function isTurnRuleVeto(message: BaseMessage): boolean {
  if (message.additional_kwargs?.[RULE_REDO_KWARG] === true) return true;
  return (
    typeOf(message) === "tool" &&
    hasMarker(message, "turn_review_veto") &&
    typeof message.content === "string" &&
    message.content.includes(`<${TURN_RULE_NOTE_TAG}>`)
  );
}

// Whether a tool result says its call never ran: called off, vetoed by the turn review, refused by
// a held review, or set aside by the graph.
export function isUnranToolResult(message: BaseMessage): boolean {
  return (
    typeOf(message) === "tool" &&
    (hasMarker(message, "called_off") ||
      hasMarker(message, "turn_review_veto") ||
      hasMarker(message, "turn_review_held") ||
      hasMarker(message, "set_aside"))
  );
}

// Whether the tool boundary refused this invoke's calls, asked by the caller of what `graph.invoke`
// returned because its own fence may answer differently now: the channel-redirect one reads
// `agent.enabled` on every ask, so an agent switched off and back on during the call would look like
// an ordinary SILENT turn, and the caller would mark the message handled without rolling back. Read
// off the terminator alone, which the rollback takes away: the refused calls stay, and the message
// that was owed, answered again by another turn, puts its reply right after them.
export function turnWasCalledOff(produced: readonly BaseMessage[]): boolean {
  const last = produced.at(-1);
  return (
    last !== undefined && typeOf(last) === "ai" && hasMarker(last, "called_off")
  );
}

// The empty message a called-off turn ends on, at the tool boundary or in the agent node (a reply's
// review awaited while the turn was lost).
export function calledOffTerminator(): AIMessage {
  return new AIMessage({
    content: "",
    additional_kwargs: { [MARKER_KWARG]: "called_off" },
  });
}
