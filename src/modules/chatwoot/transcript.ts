// The transcript of a Chatwoot conversation read off its message rows, with each outgoing line named
// by who wrote it. The monitoring agent reads it as its evidence (src/modules/observe/job.ts), and a
// turn reads it for the contact's conversations in other inboxes (src/modules/other-inboxes/).

import { formatParts, partsInTimezone } from "@/graph/time";
import { clipTextEnd } from "@/lib/text";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  buildQuoteResolver,
  type ChatwootMessageRow,
  chatwootMessageListLength,
  parseChatwootMessages,
  toAttendantRenderable,
  toRenderable,
} from "@/modules/chatwoot/messages";
import { phoneReplyMarked } from "@/modules/chatwoot/normalize";
import {
  renderAttendantMessage,
  renderInboundMessage,
} from "@/modules/chatwoot/render";

export const TRANSCRIPT_MAX_CHARS = 40_000;
// What stands in for the start of a message the window had no room for.
const CUT_MARK = "[…]";

// Every block tag the prompt fences. `notas-internas` is written by people (a pasted prompt, a
// quoted customer) and `mudancas-de-etiqueta` wraps labels the model wrote (Chatwoot's tag list
// accepts what the catalog refuses), so a closing tag can arrive inside either and end it early.
// `nota-da-equipe` wraps the question of a note turn, so no other source may open or close one.
const FENCE_TAG =
  /<\s*\/?\s*(transcricao|etiquetas-atuais|notas-internas|mudancas-de-etiqueta|nota-da-equipe)[^>]*>/gi;

// A ROW THE TRANSCRIPT CAN USE. Factored out of `transcriptFromRows` so the paging below counts the
// same thing the window measures: private notes, reactions and activity rows are not messages.
export function usableRow(m: ChatwootMessageRow): boolean {
  return (
    !m.private &&
    !m.isReaction &&
    (m.messageType === "incoming" ||
      m.messageType === "outgoing" ||
      // NOTE: a TEMPLATE IS THE ATTENDANT SPEAKING: Chatwoot files a customer-facing template send
      // under its own `message_type`, and without it a terse "sim" reaches the model without its
      // question. Activity lines stay out: they are the system narrating.
      m.messageType === "template")
  );
}

// PAGED BACKWARDS UNTIL THE WINDOW IS FULL: one read is Chatwoot's newest page (about twenty RAW
// rows, fewer usable), and the monitoring window goes to sixty. `before` walks older (the fork's
// MessageFinder honours it). BOUNDED: five pages cover that window's own ceiling, and a page adding
// no older row is the start of the conversation.
const DEFAULT_MAX_PAGES = 5;
// Chatwoot's message page: twenty rows, reactions aside (the fork's MessageFinder adds a window's
// reactions on top of its twenty, upstream has none). A page that brings FEWER holds the first
// message of the conversation, so there is nothing older to ask for, and asking costs a request on
// every tick of every conversation still shorter than a page.
const CHATWOOT_MESSAGES_PAGE = 20;

export async function readWindowRows(
  client: ChatwootClient,
  conversationId: number,
  want: number,
  maxPages: number = DEFAULT_MAX_PAGES,
  // A degraded page (a body that is not a list, or rows that do not parse) throws instead of
  // reading as the start of the conversation: for a caller that stores what it read as covered.
  // `untilIds`: messages the caller must have whatever the window holds (the notes a person asked
  // the observer, which twenty customer lines after them push out of it). Paging goes on, within
  // `maxPages`, until each is read or the pages are older than all of them.
  opts: { strict?: boolean; untilIds?: readonly number[] } = {},
): Promise<ChatwootMessageRow[]> {
  const untilIds = opts.untilIds ?? [];
  const oldestWanted = untilIds.length > 0 ? Math.min(...untilIds) : null;
  const seen = new Map<number, ChatwootMessageRow>();
  let before: number | undefined;
  for (let page = 0; page < maxPages; page++) {
    const raw = await client.getMessages(
      conversationId,
      before === undefined ? undefined : { before },
    );
    const rows = parseChatwootMessages(raw);
    if (opts.strict && chatwootMessageListLength(raw) !== rows.length)
      throw new Error("a page of the conversation did not read");
    let oldest: number | null = null;
    let added = 0;
    for (const r of rows) {
      if (!seen.has(r.id)) added += 1;
      seen.set(r.id, r);
      if (oldest === null || r.id < oldest) oldest = r.id;
    }
    // Nothing older came back: this is the start of the conversation, whatever the window asked for.
    if (added === 0 || oldest === null) break;
    // ...and so is a page Chatwoot did not fill.
    if (rows.filter((r) => !r.isReaction).length < CHATWOOT_MESSAGES_PAGE) {
      break;
    }
    let usable = 0;
    for (const r of seen.values()) if (usableRow(r)) usable += 1;
    // NOTE: ...AND THE MESSAGES THE WINDOW QUOTES: a reply can quote something on an older page,
    // and a "sim" without its question is what the quote resolver exists for. Only rendered rows
    // are asked about, within the same page bound.
    if (
      usable >= want &&
      quotesResolved(seen, want) &&
      (oldestWanted === null ||
        oldest < oldestWanted ||
        untilIds.every((id) => seen.has(id)))
    )
      break;
    before = oldest;
  }
  return [...seen.values()];
}

// Whether every quote the rendered window points at is already fetched. The window is the newest
// `want` usable rows, the same slice `transcriptFromRows` renders.
function quotesResolved(
  seen: Map<number, ChatwootMessageRow>,
  want: number,
): boolean {
  const window = [...seen.values()]
    .filter(usableRow)
    .sort((a, b) => a.id - b.id)
    .slice(-want);
  for (const r of window)
    if (r.inReplyTo !== null && !seen.has(r.inReplyTo)) return false;
  return true;
}

// The fence tags the renderers wrap machine-written text in (a transcription, an image
// description): stripped so a transcript line reads as the message, not as its markup.
export function stripFences(text: string): string {
  return text.replace(FENCE_TAG, "");
}

export interface TranscriptLine {
  // `assistant` is an AI agent of this instance, `person` someone on the team, and `attendant` an
  // outgoing message nobody can be named for (imported history, an automation, another bot).
  role: "customer" | "assistant" | "person" | "attendant";
  text: string;
  // When the message was written, kept only for a reader that renders it (`dated`).
  at?: Date | null;
  // The Chatwoot message the line renders, kept only for a reader that asks (`ids`).
  messageId?: number;
  // Who sent a customer line, from the message's own `sender.name`: in a WhatsApp group every
  // participant is a contact of their own, so this is the participant and not the group. Kept only
  // for a reader that asks (`senderNames`), and absent when the page named nobody.
  senderName?: string;
}

// What a reader asks the rendered lines to show beyond the role and the text. The monitoring block
// turns each on (`monitoring.transcript`, docs/chatwoot.md): a watcher whose tools record work about
// one message needs to name it, and one reading a group needs to know which participant spoke.
export interface TranscriptView {
  // `#m<id>`, the Chatwoot message id, at the start of the line.
  messageIds?: boolean;
  // The name of who sent a customer line, after the role: `Cliente (Maria):`.
  senderNames?: boolean;
}

// A sender's name is what a participant typed as their own profile name: one line, no fence tag,
// bounded, so it can neither open a line of its own nor close the transcript block.
const SENDER_NAME_MAX_CHARS = 80;
function cleanSenderName(name: string | null | undefined): string | null {
  if (!name) return null;
  const one = stripFences(name).replace(/\s+/g, " ").trim();
  return one ? clipTextEnd(one, SENDER_NAME_MAX_CHARS) : null;
}

const ROLE_LABEL: Record<TranscriptLine["role"], string> = {
  customer: "Cliente",
  assistant: "Assistente virtual",
  person: "Atendente (pessoa)",
  attendant: "Atendente",
};

// Who wrote an outgoing message, from what Chatwoot and the platform recorded on it. Imported
// history first: its sender is whoever ran the import, not who wrote the words.
function outgoingRole(
  m: ChatwootMessageRow,
  ownBotIds: ReadonlySet<number>,
  whatsappProvider: string | null,
): TranscriptLine["role"] {
  if (m.imported) return "attendant";
  if (m.platformSent === true) return "assistant";
  if (m.senderType === "agent_bot")
    return m.senderId !== null && ownBotIds.has(m.senderId)
      ? "assistant"
      : "attendant";
  if (m.senderType === "user") return "person";
  // A paired-phone reply is a person only where its marks can be trusted (`phoneReplyMarked`):
  // elsewhere a lost send response comes back as the same sender-less, marked echo of our own reply.
  if (m.senderType === null && phoneReplyMarked(m, whatsappProvider))
    return "person";
  return "attendant";
}

// The newest `limit` public messages of the conversation, oldest first, rendered per direction the
// way the turn and the memory render them (so a transcription or an image description is read).
export function transcriptFromRows(
  rows: ChatwootMessageRow[],
  limit: number,
  // The Chatwoot agent bot ids this instance provisioned, every agent's and not only the observer's.
  // `dated` keeps each message's own time, for a reader with no other clock for a relative word.
  opts: {
    ownBotIds?: ReadonlySet<number>;
    // The inbox's WhatsApp provider, which says whether a phone reply's marks name a person.
    whatsappProvider?: string | null;
    dated?: boolean;
    ids?: boolean;
    senderNames?: boolean;
  } = {},
): TranscriptLine[] {
  const ownBotIds = opts.ownBotIds ?? new Set<number>();
  const whatsappProvider = opts.whatsappProvider ?? null;
  // Built from every PUBLIC row fetched, not from the windowed slice: a reply inside the window can
  // quote a message older than it, and the quote is then the only thing that says what it is about.
  // What stays out of the lines stays out of the quotes: a private note, a reaction, an activity row.
  const resolveQuoted = buildQuoteResolver(rows.filter(usableRow));
  const usable = rows
    .filter(usableRow)
    .sort((a, b) => a.id - b.id)
    .slice(-limit);
  const out: TranscriptLine[] = [];
  for (const m of usable) {
    const text =
      m.messageType === "incoming"
        ? renderInboundMessage(
            // NOTE: `toRenderable`, not spelled here, so an email's subject reaches the observer as
            // it reaches the turn and the memory fold (a subject-only email is not a blank line).
            toRenderable(m),
            // NOTE: WHAT A REPLY IS ANSWERING, resolved off the rows the window fetched (as the
            // debounce path does), so a quoted "sim" reaches the model with the demand it answers.
            // The observer audience drops the requests aimed at the responder from every marker.
            { resolveQuoted, audience: "observer" },
          )
        : // NOTE: Filled by `overlayMediaAnnotations` above for a reply this process just read, and by
          // the attachment's own meta on the fork.
          renderAttendantMessage(toAttendantRenderable(m));
    const clean = stripFences(text).trim();
    if (!clean) continue;
    const senderName =
      opts.senderNames && m.messageType === "incoming"
        ? cleanSenderName(m.senderName)
        : null;
    out.push({
      role:
        m.messageType === "incoming"
          ? "customer"
          : outgoingRole(m, ownBotIds, whatsappProvider),
      text: clean,
      ...(opts.dated ? { at: m.createdAt ?? null } : {}),
      ...(opts.ids ? { messageId: m.id } : {}),
      ...(senderName ? { senderName } : {}),
    });
  }
  return out;
}

// Kept from the newest message back, within `maxChars`. The budget is spent per MESSAGE, not on the
// joined text: a cut inside the joined text lands mid-message, and the oldest line kept then starts
// with no label (or, in a multi-line message, as a bare continuation line), so the model reads words
// it cannot attribute. The message the budget runs out on keeps its label and says it was cut.
// With a timezone, a dated line is prefixed with its local date and time: a "hoje" written weeks ago
// is read against the day it was written, not the day it is read. The view adds the message id and
// the sender's name, each only where the line carries it.
export function renderTranscript(
  lines: readonly TranscriptLine[],
  maxChars: number = TRANSCRIPT_MAX_CHARS,
  timezone?: string,
  view: TranscriptView = {},
): string {
  const kept: string[] = [];
  let room = maxChars;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as TranscriptLine;
    const sep = kept.length > 0 ? 1 : 0;
    const stamp: string[] = [];
    if (view.messageIds && l.messageId !== undefined)
      stamp.push(`#m${l.messageId}`);
    if (timezone && l.at)
      stamp.push(
        formatParts(partsInTimezone(l.at, timezone), "DD/MM/YYYY HH:mm"),
      );
    const when = stamp.length > 0 ? `[${stamp.join(" · ")}] ` : "";
    const who =
      view.senderNames && l.senderName
        ? `${ROLE_LABEL[l.role]} (${l.senderName})`
        : ROLE_LABEL[l.role];
    const label = `${when}${who}: `;
    const line = `${label}${l.text}`;
    if (line.length + sep <= room) {
      kept.unshift(line);
      room -= line.length + sep;
      continue;
    }
    const prefix = `${label}${CUT_MARK} `;
    const tail = room - sep - prefix.length;
    if (tail > 0) kept.unshift(prefix + clipTextEnd(l.text, tail));
    break;
  }
  return kept.join("\n");
}
