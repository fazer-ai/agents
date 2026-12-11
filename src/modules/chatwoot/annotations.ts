import type { FileReading } from "@/graph/markers";
import type { UnreadFile } from "@/modules/vision/unread";
import type { ChatwootMessageRow } from "./messages";
import { mergeReadings, readingsText } from "./render";

// In-process fallback for the eager media annotations (STT transcription, vision extraction). The
// canonical store is the Chatwoot attachment meta, but that PATCH route only exists on the fazer.ai
// fork; on upstream it 404s and the flush re-fetch reads an empty meta. The eager pass stashes every
// annotation here and the flush (and the quote page) overlays what the meta is missing, so the fork
// write-back is an enrichment, never a requirement. Memory only, TTL and size bound: message bodies
// never reach our DB, and the single-replica invariant (docs/deploy.md) lets this process's memory
// reach both the webhook and the flush worker.

export interface MediaAnnotation {
  transcribedText?: string;
  // The voice note was transcribed and nothing usable came back (empty, or withheld for low
  // confidence). Kept so a later delivery of the same message does not draw a new sample, which
  // could be a hallucination the model happens to be sure of.
  transcriptionEmpty?: boolean;
  // The voice note's download failed on something that may pass (`isTransientAttachmentFailure`),
  // so it was never sent to the provider: the reply's turn tries it again.
  transcriptionUnavailable?: boolean;
  // The provider call was cut by its own time limit: the note was sent and no answer came. Not a
  // refusal and not silence, so it reads as late, and it is not sent again.
  transcriptionTimedOut?: boolean;
  imageDescription?: string;
  extractedText?: string;
  // The two above, one reading per file and keyed by its attachment (`FileReading`).
  fileReadings?: FileReading[];
  // How many attachments the eager pass did NOT read (over the cap, or failed): the model's move is
  // the same for both. A count, never text: it crosses the debounce re-fetch, and the renderer
  // phrases the notice like every other marker.
  attachmentsUnread?: number;
  // The unread files the pass tried, each with its name and cause, so the renderer can say what to
  // ask for. Memory only, like everything here: the name is the customer's text.
  unreadFiles?: UnreadFile[];
  // The pass went through the email body's images too. They leave no meta anywhere, so this is the
  // only record that they were read, or were all ornaments.
  bodyRead?: boolean;
}

const TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 2000;

const store = new Map<string, { at: number; note: MediaAnnotation }>();
// One vision read per file, under the same retention as the annotations: a later delivery of the
// message reuses it instead of paying the provider again.
const fileReads = new Map<string, { at: number; value: unknown }>();
let sweepTimer: ReturnType<typeof setTimeout> | undefined;
// When this store came to exist. A wait that began before it has marks this process never held.
let bornAt = Date.now();

export function mediaAnnotationsBornAt(): number {
  return bornAt;
}

function keyOf(tenantId: bigint, instanceId: bigint, messageId: number) {
  return `${tenantId}:${instanceId}:${messageId}`;
}

// Deletes every annotation past the TTL. Called on each stash AND by the scheduled sweeper below,
// so an idle process (no further voice notes) still FORGETS old transcriptions rather than holding
// them in memory until restart — the overlay's own TTL check only hides them from readers.
export function sweepMediaAnnotations(nowMs: number = Date.now()): void {
  for (const [k, v] of store) {
    // NOTE: Inclusive boundary: the scheduled sweep wakes exactly at `at + TTL_MS`, so a strict `>`
    // would leave the entry in place and re-arm a zero-delay timer instead of reclaiming it.
    if (nowMs - v.at >= TTL_MS) store.delete(k);
  }
  for (const [k, v] of fileReads) {
    if (nowMs - v.at >= TTL_MS) fileReads.delete(k);
  }
}

// Second, independent bound: a burst that outruns the TTL is capped by entry count. Map
// iteration is insertion-ordered and stash() re-inserts on update, so the front is the oldest.
function enforceSizeCap(): void {
  for (const map of [store, fileReads] as Map<string, unknown>[]) {
    while (map.size > MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}

// Delay until the EARLIEST retained annotation expires (null when the store is empty). Map
// iteration is insertion-ordered and stash() re-inserts on update, so the first entry is the
// oldest. A flat TTL_MS delay would instead let an annotation stashed right after a sweep sit for
// nearly two TTLs before the next one runs.
export function nextSweepDelayMs(nowMs: number = Date.now()): number | null {
  const firsts = [store.values().next().value, fileReads.values().next().value];
  const at = Math.min(...firsts.flatMap((e) => (e ? [e.at] : [])));
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at + TTL_MS - nowMs);
}

// One rescheduled timer, armed only while the store holds something and unref'd (same idiom
// as the alert worker) so a pending sweep never keeps the process alive at shutdown.
function scheduleSweep(nowMs: number): void {
  if (sweepTimer) return;
  const delay = nextSweepDelayMs(nowMs);
  if (delay === null) return;
  sweepTimer = setTimeout(() => {
    sweepTimer = undefined;
    const now = Date.now();
    sweepMediaAnnotations(now);
    scheduleSweep(now);
  }, delay);
  sweepTimer.unref?.();
}

// Records a completed annotation for a message, merging with any field the other eager pass already
// stashed (an audio and an image can ride the same message).
export function stashMediaAnnotation(
  target: { tenantId: bigint; instanceId: bigint; messageId: number },
  note: MediaAnnotation,
  nowMs: number = Date.now(),
): void {
  const k = keyOf(target.tenantId, target.instanceId, target.messageId);
  const prev = store.get(k);
  store.delete(k);
  store.set(k, { at: nowMs, note: { ...prev?.note, ...note } });
  sweepMediaAnnotations(nowMs);
  enforceSizeCap();
  scheduleSweep(nowMs);
  // The words are what a waiting flush needs, and they exist from here: the pass that stashed them
  // may still be writing them back to Chatwoot, which a flush has no reason to wait for.
  if (note.transcribedText || note.transcriptionEmpty) {
    const open = openTranscriptions.get(k);
    if (open) for (const wake of [...open.waiters]) wake();
  }
}

// One message's annotation, when this process still holds it. The audio reply stashes the text it
// spoke under the id Chatwoot gave the send, so a channel failure reported minutes later recovers
// the reply on an upstream Chatwoot that drops the attachment metadata.
export function mediaAnnotationFor(
  tenantId: bigint,
  instanceId: bigint,
  messageId: number,
  nowMs: number = Date.now(),
): MediaAnnotation | null {
  const hit = store.get(keyOf(tenantId, instanceId, messageId));
  if (!hit || nowMs - hit.at >= TTL_MS) return null;
  return hit.note;
}

// Fills IN PLACE the annotation fields a fetched page is missing. A value already present on the
// attachment meta (the fork write-back landed) is authoritative and never overwritten.
export function overlayMediaAnnotations(
  tenantId: bigint,
  instanceId: bigint,
  rows: ChatwootMessageRow[],
  nowMs: number = Date.now(),
): void {
  for (const row of rows) {
    const hit = store.get(keyOf(tenantId, instanceId, row.id));
    if (!hit || nowMs - hit.at >= TTL_MS) continue;
    row.transcribedText ??= hit.note.transcribedText ?? null;
    // NOTE: Both values: a later download that cleared the mark has to reach a row an earlier overlay
    // marked.
    if (hit.note.transcriptionUnavailable !== undefined && !row.transcribedText)
      row.transcriptionUnavailable = hit.note.transcriptionUnavailable;
    if (hit.note.transcriptionTimedOut && !row.transcribedText)
      row.transcriptionLate = true;
    // NOTE: the vision fields are aggregates, so "meta wins" inverts. The write-back is per
    // attachment, so a page with one of two meta writes landed carries a partial description that
    // `??=` would keep. The stash is written once by the pass that produced all of them (idempotent
    // per message, message-keyed, 15-minute TTL), so when present it is the more complete reading of
    // the same extraction. Absent (another process, past the TTL), the meta answers.
    if (hit.note.bodyRead) row.bodyRead = true;
    row.imageDescription =
      hit.note.imageDescription ?? row.imageDescription ?? null;
    row.extractedText = hit.note.extractedText ?? row.extractedText ?? null;
    // NOTE: Per file, the stash's reading winning: a page whose meta read a file the pass did not
    // keeps it, and the aggregates are rebuilt from the same list so text and keys agree.
    if (hit.note.fileReadings) {
      const merged = mergeReadings(
        hit.note.fileReadings,
        row.fileReadings ?? [],
      );
      row.fileReadings = merged;
      row.imageDescription = readingsText(merged, "image");
      row.extractedText = readingsText(merged, "document");
    }
    // Not `??=` on a field the fetched page never carries: the re-fetch cannot know what the eager
    // pass declined to open, so the stash is the only source and always wins here.
    if (hit.note.attachmentsUnread)
      row.attachmentsUnread = hit.note.attachmentsUnread;
    if (hit.note.unreadFiles?.length) row.unreadFiles = hit.note.unreadFiles;
  }
}

export function rememberFileRead(
  key: string,
  value: unknown,
  nowMs: number = Date.now(),
): void {
  fileReads.delete(key);
  fileReads.set(key, { at: nowMs, value });
  sweepMediaAnnotations(nowMs);
  enforceSizeCap();
  scheduleSweep(nowMs);
}

export function fileReadFor(
  key: string,
  nowMs: number = Date.now(),
): { value: unknown } | null {
  const hit = fileReads.get(key);
  if (!hit || nowMs - hit.at >= TTL_MS) return null;
  return { value: hit.value };
}

// Transcriptions this process is running right now, per message, so a flush that re-reads the thread
// while one is in flight can wait for its words instead of rendering the audio as unheard. Opened by
// the eager pass before it resolves anything and closed when it settles, with or without text; a
// count, because two deliveries of one message can run the pass at once.
const openTranscriptions = new Map<
  string,
  { count: number; waiters: Set<() => void> }
>();

// Whether this process is transcribing the message right now.
export function transcriptionOpen(
  tenantId: bigint,
  instanceId: bigint,
  messageId: number,
): boolean {
  return openTranscriptions.has(keyOf(tenantId, instanceId, messageId));
}

// The provider's answer is in for this note: words, nothing usable, or no answer inside its time
// limit. None of the three is asked for again by an automatic read.
export function audioSettled(note: MediaAnnotation | null): boolean {
  return Boolean(
    note?.transcribedText ||
      note?.transcriptionEmpty ||
      note?.transcriptionTimedOut,
  );
}

// A transcription in flight that has no result yet. A duplicate delivery opens one again for a note
// whose result is already stashed: that note is settled, heard or not.
export function transcriptionPending(
  tenantId: bigint,
  instanceId: bigint,
  messageId: number,
): boolean {
  if (!transcriptionOpen(tenantId, instanceId, messageId)) return false;
  const note = mediaAnnotationFor(tenantId, instanceId, messageId);
  return !audioSettled(note);
}

// Announces a transcription in flight for a message. The returned function closes it, once.
export function openTranscription(target: {
  tenantId: bigint;
  instanceId: bigint;
  messageId: number;
}): () => void {
  const k = keyOf(target.tenantId, target.instanceId, target.messageId);
  const entry = openTranscriptions.get(k) ?? { count: 0, waiters: new Set() };
  entry.count += 1;
  openTranscriptions.set(k, entry);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    entry.count -= 1;
    if (entry.count > 0) return;
    openTranscriptions.delete(k);
    for (const wake of entry.waiters) wake();
  };
}

// Waits until every one of these messages has its transcription settled (closed, or its words
// stashed), the time runs out, or the signal aborts, whichever comes first; one deadline for all of
// them, never one per message. Resolves to whether anything was open to wait for. A message with
// nothing open, or whose words are already stashed, costs nothing.
export async function awaitOpenTranscriptions(
  tenantId: bigint,
  instanceId: bigint,
  messageIds: number[],
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<boolean> {
  const open = messageIds
    .filter((id) => {
      const note = mediaAnnotationFor(tenantId, instanceId, id);
      return !audioSettled(note);
    })
    .map((id) => openTranscriptions.get(keyOf(tenantId, instanceId, id)))
    .filter((e): e is { count: number; waiters: Set<() => void> } => !!e);
  if (open.length === 0 || opts.signal?.aborted) return open.length > 0;
  await new Promise<void>((resolve) => {
    let pending = open.length;
    const wakes: Array<[Set<() => void>, () => void]> = [];
    const finish = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", finish);
      for (const [set, wake] of wakes) set.delete(wake);
      resolve();
    };
    const timer = setTimeout(finish, opts.timeoutMs);
    timer.unref?.();
    opts.signal?.addEventListener("abort", finish, { once: true });
    for (const entry of open) {
      // Leaves the set on its first call, so a stash and a close for the same message count once.
      const wake = () => {
        entry.waiters.delete(wake);
        pending -= 1;
        if (pending === 0) finish();
      };
      entry.waiters.add(wake);
      wakes.push([entry.waiters, wake]);
    }
  });
  return true;
}

// How long a conversation still counts as having a file on its way after the delivery that said so
// let go: its flush is armed by then, and a message landing in between has to see it.
// The message each delivery in flight is reading, per conversation it holds (null: no message id).
const arrivingConversations = new Map<string, Array<number | null>>();

// A delivery's claim that a file of its message is on its way. The delivery owns it from the first
// 404 to its own exit: no reader of a single file can end it, and another delivery's is its own.
// There is no grace after the exit: by then the delivery's flush row is committed and says the same.
export interface MediaArrivingHold {
  // Whether a delivery of ANOTHER message of the conversation holds it. The owner's own mark is left
  // out, and so is a second delivery of the same message (a create and its update overlap): the
  // message's file is judged by what its own pass found. A delivery that finds others joins their
  // wait and holds the conversation too, so the one it waits behind cannot overtake it before its
  // row lands.
  others(): boolean;
  // This delivery is reading its message's file. Counted once.
  mark(): void;
  // The delivery armed its flush, chose its turn, or ended. Counted once, and nothing before `mark`.
  release(): void;
}

export function mediaArrivingHold(target: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number | null;
  messageId?: number | null;
}): MediaArrivingHold {
  const { conversationId } = target;
  if (conversationId === null)
    return { mark() {}, release() {}, others: () => false };
  const k = keyOf(target.tenantId, target.instanceId, conversationId);
  const messageId = target.messageId ?? null;
  let holding = false;
  let released = false;
  const mark = () => {
    if (holding || released) return;
    holding = true;
    arrivingConversations.set(k, [
      ...(arrivingConversations.get(k) ?? []),
      messageId,
    ]);
  };
  return {
    others() {
      const held = arrivingConversations.get(k) ?? [];
      const same = held.filter((id) => id === messageId).length;
      // Without a message id nothing says two holds are the same message: only its own is left out.
      const mine = messageId === null ? (holding ? 1 : 0) : same;
      if (held.length - mine > 0) mark();
      return held.length - mine > 0;
    },
    mark,
    release() {
      if (released) return;
      released = true;
      if (!holding) return;
      holding = false;
      const held = [...(arrivingConversations.get(k) ?? [])];
      const at = held.indexOf(messageId);
      if (at >= 0) held.splice(at, 1);
      if (held.length > 0) arrivingConversations.set(k, held);
      else arrivingConversations.delete(k);
    },
  };
}

export function conversationMediaArriving(
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
): boolean {
  return arrivingConversations.has(keyOf(tenantId, instanceId, conversationId));
}

// Test isolation only — production never clears the store wholesale (the TTL sweep does).
export function clearMediaAnnotations(): void {
  store.clear();
  fileReads.clear();
  openTranscriptions.clear();
  arrivingConversations.clear();
  bornAt = Date.now();
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = undefined;
  }
}

// How many annotations are actually RETAINED (not merely hidden from the overlay). Exposed so
// the TTL-deletion contract is assertable.
export function mediaAnnotationCount(): number {
  return store.size + fileReads.size;
}

// A file of this message is still being written to storage rather than unreadable: the download
// failed on something that may pass (`isTransientAttachmentFailure`) on the voice note, or on every
// unread file the pass tried, read siblings or not (an album with one file late). A count above the
// tried files means some went over the cap and were never tried, and those will not arrive by waiting.
export function mediaStillArriving(m: {
  transcribedText?: string | null;
  transcriptionUnavailable?: boolean;
  attachmentsUnread?: number | null;
  unreadFiles?: UnreadFile[] | null;
}): boolean {
  if (m.transcriptionUnavailable && !m.transcribedText) return true;
  const tried = m.unreadFiles ?? [];
  return (
    tried.length > 0 &&
    tried.length === (m.attachmentsUnread ?? 0) &&
    tried.every((f) => f.retryable)
  );
}
