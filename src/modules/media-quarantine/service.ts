// Media quarantine (docs/media-quarantine.md): the contacts whose files no longer go to any vision
// provider after a read raised a child-safety signal. One core for the vision path, the cross-inbox
// carry, the console, REST and MCP.
//
// A quarantine holds the CONTACT (the mirrored `contacts` row), in every conversation of the instance;
// when the conversation had no mirrored contact yet, it holds that conversation. Released only by an
// administrator, on the audit trail. No content is ever stored: no description, no provider text, no
// URL, no bytes.

import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { withEntityLock } from "@/lib/locks";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { upsertJobRow } from "@/modules/scheduler/service";
import type { ChildSafetySignal } from "./signal";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function requireTenantId(ctx: TenantContext): bigint {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  return ctx.tenantId;
}

// Where a vision read stands: the conversation it belongs to, in the instance's ids.
export interface MediaScope {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
  // The sender's Chatwoot contact id, when the caller read it off the message (the webhook's
  // `meta.sender`, a fetched row's sender). The quarantine applies to the sender: a new episode is
  // the sender's, and a check holds the file when either the sender or the conversation's mirrored
  // contact is held, so a contact move or an older message cannot clear it.
  chatwootContactId?: number | null;
  // The message's author could not be read with certainty (media-quarantine/author.ts): the file is
  // held whenever any quarantine is in force on the instance.
  authorUnknown?: boolean;
}

interface ConversationRef {
  // Null when only the sender is known: the conversation has no mirror row yet.
  id: bigint | null;
  contactId: bigint | null;
  chatwootContactId: number | null;
  chatwootInboxId: number | null;
  // The conversation's mirrored contact when it is not the named sender.
  mirror?: { contactId: bigint | null; chatwootContactId: number | null };
}

async function conversationRef(
  db: ScopedDb,
  scope: MediaScope,
): Promise<ConversationRef | null> {
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: scope.tenantId,
        chatwootInstanceId: scope.instanceId,
        chatwootConversationId: scope.chatwootConversationId,
      },
    },
    select: {
      id: true,
      contactId: true,
      contact: { select: { chatwootContactId: true } },
      inbox: { select: { chatwootInboxId: true } },
    },
  });
  const mirrored = {
    contactId: conv?.contactId ?? null,
    chatwootContactId: conv?.contact?.chatwootContactId ?? null,
  };
  const senderId = scope.chatwootContactId ?? null;
  // The message names its sender, and the mirror says someone else or nobody: the sender is who the
  // episode is about, found by its id whether or not its contact is mirrored.
  if (senderId !== null && senderId !== mirrored.chatwootContactId) {
    const sender = await db.contact.findFirst({
      where: {
        tenantId: scope.tenantId,
        chatwootInstanceId: scope.instanceId,
        chatwootContactId: senderId,
      },
      select: { id: true },
    });
    return {
      id: conv?.id ?? null,
      contactId: sender?.id ?? null,
      chatwootContactId: senderId,
      chatwootInboxId: conv?.inbox?.chatwootInboxId ?? null,
      ...(mirrored.contactId !== null ? { mirror: mirrored } : {}),
    };
  }
  if (!conv) return null;
  return {
    id: conv.id,
    contactId: mirrored.contactId,
    chatwootContactId: mirrored.chatwootContactId,
    chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
  };
}

// The quarantine in force over this conversation's media, if any: its contact's, or one held by a
// conversation of that contact, opened before the contact was mirrored (its row keeps
// `contact_id` null, and the contact's other conversations reach it through that conversation's
// mirror row). One indexed query on the database side, over the account's active episodes only.
// `forWrite`: asked by a new signal, which joins an episode only when it covers that sender. One
// flagged in the same conversation, or in a conversation the mirror now gives this sender, for
// another named sender does not, or the new sender would stay clear everywhere else; one whose
// sender was never known does.
async function activeQuarantineId(
  db: ScopedDb,
  scope: MediaScope,
  ref: ConversationRef | null,
  forWrite = false,
): Promise<bigint | null> {
  const contactId = ref?.contactId ?? null;
  const chatwootContactId = ref?.chatwootContactId ?? null;
  const named = forWrite && (contactId !== null || chatwootContactId !== null);
  const rows = await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT mq.id FROM media_quarantines mq
     WHERE mq.tenant_id = ${scope.tenantId}
       AND mq.released_at IS NULL
       AND (
         (${contactId}::bigint IS NOT NULL AND mq.contact_id = ${contactId}::bigint)
         OR (
           mq.chatwoot_instance_id = ${scope.instanceId}
           AND (
             (mq.chatwoot_conversation_id = ${scope.chatwootConversationId}
               AND (NOT ${named}::boolean
                    OR (mq.contact_id IS NULL AND mq.chatwoot_contact_id IS NULL)))
             OR (${chatwootContactId}::int IS NOT NULL
                 AND mq.chatwoot_contact_id = ${chatwootContactId}::int)
             OR (${contactId}::bigint IS NOT NULL
                 AND (NOT ${named}::boolean
                      OR (mq.contact_id IS NULL AND mq.chatwoot_contact_id IS NULL))
                 AND EXISTS (
               SELECT 1 FROM conversations c
                WHERE c.tenant_id = mq.tenant_id
                  AND c.chatwoot_instance_id = mq.chatwoot_instance_id
                  AND c.chatwoot_conversation_id = mq.chatwoot_conversation_id
                  AND c.contact_id = ${contactId}::bigint))
           )
         )
       )
     ORDER BY mq.id
     LIMIT 1`;
  return rows[0]?.id ?? null;
}

// A quarantine whose row could not be written (the insert refused, even retried) is held here, in
// this process, and retried on a timer until it is written: meanwhile its conversation, and once the
// mirror answers, every conversation of its contact, is held. A restart before the write loses it,
// which the note and the alert of that signal tell the team (handle.ts).
interface UnrecordedHold {
  source: QuarantineSource;
  readingAgentId: bigint | null;
  // What the fallback response already did, carried onto the row once it is written, so its job
  // does not reopen or reroute a conversation a person may have handled meanwhile.
  progress?: FallbackProgress;
}
// What a fallback response did in Chatwoot, shared by every hold of its conversation.
export interface FallbackProgress {
  openAttemptedAt?: Date;
  openedAt?: Date;
  handedOffAt?: Date;
}
// Keyed by conversation AND sender: two senders flagged in one conversation are two holds, each
// written as its own episode, while the conversation's fallback response is made once.
const unrecorded = new Map<string, UnrecordedHold>();
// Bumped on every hold added in this process, per tenant and Chatwoot instance: a check that read the
// holds and then waited on the database asks them again when its instance's moved, since a hold
// raised meanwhile may not be a row yet. Other instances' holds cannot touch its file.
const holdsVersions = new Map<string, number>();
function instanceKey(scope: { tenantId: bigint; instanceId: bigint }): string {
  return `${scope.tenantId}:${scope.instanceId}`;
}
function holdsVersionOf(scope: { tenantId: bigint; instanceId: bigint }) {
  return holdsVersions.get(instanceKey(scope)) ?? 0;
}
function bumpHolds(scope: { tenantId: bigint; instanceId: bigint }): void {
  holdsVersions.set(instanceKey(scope), holdsVersionOf(scope) + 1);
}
// The holds' versions of every instance of the tenant, or of one instance.
function holdsVersionsOf(tenantId: bigint, instanceId: bigint | null): number {
  if (instanceId !== null) return holdsVersionOf({ tenantId, instanceId });
  let sum = 0;
  for (const [k, v] of holdsVersions)
    if (k.startsWith(`${tenantId}:`)) sum += v;
  return sum;
}
// Taken before a decision's database reads: the function it returns answers, synchronously, whether
// no hold of the tenant was raised in this process since. Checked at the write boundary, after the
// last await, so a hold raised during any wait in between stops the write.
export function quarantineHoldsFence(tenantId: bigint): () => boolean {
  const version = holdsVersionsOf(tenantId, null);
  return () => holdsVersionsOf(tenantId, null) === version;
}
// One provider upload at a time per conversation in this process: the next waits for the one in
// flight to release, which it does once its signal, if any, is a hold. A burst of files of one
// conversation is then read one by one, and a file queued behind a flagged one is not sent.
const uploadTurns = new Map<string, Promise<void>>();
const uploadWaiters = new Map<string, number>();
// Test seam: how many reads of this conversation wait for their upload turn.
export function _uploadTurnWaiters(scope: {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
}): number {
  return (
    uploadWaiters.get(
      `${scope.tenantId}:${scope.instanceId}:${scope.chatwootConversationId}`,
    ) ?? 0
  );
}
export async function acquireUploadTurn(scope: {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
}): Promise<() => void> {
  const key = `${scope.tenantId}:${scope.instanceId}:${scope.chatwootConversationId}`;
  const prev = uploadTurns.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => mine);
  uploadTurns.set(key, tail);
  uploadWaiters.set(key, (uploadWaiters.get(key) ?? 0) + 1);
  try {
    await prev;
  } finally {
    const n = (uploadWaiters.get(key) ?? 1) - 1;
    if (n > 0) uploadWaiters.set(key, n);
    else uploadWaiters.delete(key);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
    if (uploadTurns.get(key) === tail) uploadTurns.delete(key);
  };
}
// Whether this process holds a signal of these accounts whose episode is not a row yet.
export function hasUnrecordedHold(
  tenantId: bigint,
  instanceIds: bigint[],
): boolean {
  for (const h of unrecorded.values())
    if (
      h.source.tenantId === tenantId &&
      instanceIds.includes(h.source.instanceId)
    )
      return true;
  return false;
}
let retryTimer: ReturnType<typeof setTimeout> | null = null;
export const UNRECORDED_RETRY_MS = 30_000;
function conversationKey(scope: MediaScope): string {
  return `${scope.tenantId}:${scope.instanceId}:${scope.chatwootConversationId}`;
}
function unrecordedKey(scope: MediaScope): string {
  return `${conversationKey(scope)}:${scope.chatwootContactId ?? ""}`;
}
// Whether any hold of this process is on this very conversation, whoever its sender.
function conversationHeld(scope: MediaScope): boolean {
  const conv = conversationKey(scope);
  for (const h of unrecorded.values())
    if (conversationKey(h.source) === conv) return true;
  return false;
}
// The conversations whose fallback response is still making its Chatwoot writes.
const responding = new Set<string>();
// A signal's hold before its row is even attempted: the read that raised it holds the conversation
// in this process from the moment the answer came back. Its row's write drops it, or turns it into
// an unrecorded hold when the write fails (handle.ts).
export function holdProvisional(source: QuarantineSource): void {
  const key = unrecordedKey(source);
  if (!unrecorded.has(key)) {
    unrecorded.set(key, { source, readingAgentId: null });
    bumpHolds(source);
  }
}
// A written row settles every hold of its sender in this conversation: a fallback hold of an earlier
// read whose write failed is dropped too (so a release is not undone by the timer writing it again),
// its progress already carried onto the row by `quarantineMedia`.
export function fallbackProgressOf(
  source: MediaScope,
): FallbackProgress | undefined {
  return unrecorded.get(unrecordedKey(source))?.progress;
}
export function settleHold(source: MediaScope): void {
  const key = unrecordedKey(source);
  unrecorded.delete(key);
  retrying.delete(key);
}
export function dropProvisional(source: MediaScope): void {
  const key = unrecordedKey(source);
  // Only a provisional one: a hold waiting on the retry timer stays until its row is written.
  if (unrecorded.get(key)?.progress === undefined && !retrying.has(key))
    unrecorded.delete(key);
}
const retrying = new Set<string>();

// A read whose write failed in a conversation another read's fallback already answers: it keeps a
// hold of its own (its sender is written as its own episode) on that fallback's progress, armed once
// the fallback's Chatwoot writes are done, and makes no second open, routing, note or alert. False
// when there is no such fallback, and the caller is the responder.
export function joinFallback(
  source: QuarantineSource,
  readingAgentId: bigint | null,
  base: PrismaClient = basePrisma,
): boolean {
  const conv = conversationKey(source);
  const shared = [...unrecorded.values()].find(
    (h) => conversationKey(h.source) === conv && h.progress !== undefined,
  )?.progress;
  if (!shared) return false;
  holdUnrecorded(source, readingAgentId, base, shared, {
    armed: !responding.has(conv),
  });
  return true;
}
// The responder's hold: effective at once, armed (with every hold that joined it) by `endFallback`.
export function beginFallback(
  source: QuarantineSource,
  readingAgentId: bigint | null,
  base: PrismaClient,
  progress: FallbackProgress,
): void {
  responding.add(conversationKey(source));
  holdUnrecorded(source, readingAgentId, base, progress, { armed: false });
}
export function endFallback(
  source: MediaScope,
  base: PrismaClient = basePrisma,
): void {
  const conv = conversationKey(source);
  responding.delete(conv);
  for (const h of [...unrecorded.values()])
    if (conversationKey(h.source) === conv && h.progress !== undefined)
      armUnrecorded(h.source, base);
}

export function holdUnrecorded(
  source: QuarantineSource,
  readingAgentId: bigint | null,
  base: PrismaClient = basePrisma,
  progress: FallbackProgress = {},
  opts: { armed?: boolean } = {},
): void {
  const key = unrecordedKey(source);
  unrecorded.set(key, { source, readingAgentId, progress });
  bumpHolds(source);
  if (opts.armed !== false) armUnrecorded(source, base);
}
// Hands a hold to the retry timer. The fallback response arms its hold only once its own Chatwoot
// writes are done, so the timer cannot write the row, and arm its job, while they are in flight.
export function armUnrecorded(
  source: MediaScope,
  base: PrismaClient = basePrisma,
): void {
  const key = unrecordedKey(source);
  if (!unrecorded.has(key)) return;
  retrying.add(key);
  if (retryTimer === null) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryUnrecordedHolds(base);
    }, UNRECORDED_RETRY_MS);
    retryTimer.unref?.();
  }
}
// Writes the held quarantines it can; the ones still refused wait for the next timer.
export async function retryUnrecordedHolds(
  base: PrismaClient = basePrisma,
): Promise<number> {
  let left = 0;
  for (const [key, hold] of [...unrecorded]) {
    // A provisional hold belongs to the read that raised it, which writes it with its own agent.
    if (!retrying.has(key)) continue;
    try {
      await quarantineMedia(hold.source, base, {
        readingAgentId: hold.readingAgentId,
        progress: hold.progress,
      });
      unrecorded.delete(key);
      retrying.delete(key);
    } catch {
      left += 1;
    }
  }
  if (left > 0 && retryTimer === null) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryUnrecordedHolds(base);
    }, UNRECORDED_RETRY_MS);
    retryTimer.unref?.();
  }
  return left;
}
export function _resetUnrecordedHolds(): void {
  unrecorded.clear();
  retrying.clear();
  responding.clear();
  holdsVersions.clear();
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

// Whether a hold kept in this process covers this conversation: its own, or one of a conversation of
// the same contact.
async function heldUnrecorded(
  db: ScopedDb,
  scope: MediaScope,
  ref: ConversationRef | null,
): Promise<boolean> {
  if (unrecorded.size === 0) return false;
  if (conversationHeld(scope)) return true;
  const holds = [...unrecorded.values()].filter(
    (h) =>
      h.source.tenantId === scope.tenantId &&
      h.source.instanceId === scope.instanceId,
  );
  // The same sender named by both messages, mirrored or not.
  const senderId = ref?.chatwootContactId ?? null;
  if (
    senderId != null &&
    holds.some((h) => h.source.chatwootContactId === senderId)
  )
    return true;
  if (ref?.contactId == null) return false;
  const conversations = holds.map((h) => h.source.chatwootConversationId);
  if (conversations.length === 0) return false;
  const sibling = await db.conversation.findFirst({
    where: {
      tenantId: scope.tenantId,
      chatwootInstanceId: scope.instanceId,
      chatwootConversationId: { in: conversations },
      contactId: ref.contactId,
    },
    select: { id: true },
  });
  return sibling !== null;
}

// `held`: a quarantine covers the file. `withheld`: who sent it could not be told (an unknown author,
// or a conversation nobody is mirrored on) while a quarantine is in force on the instance, so it is
// not cleared; policy, not an outage. `unknown`: the check itself could not run. Only `clear` reads.
export type QuarantineAnswer = "held" | "withheld" | "clear" | "unknown";

// Whether this conversation's media is held, or `unknown` when the check could not run. Asked
// before every vision read, before the download, and again before each upload attempt.
export async function mediaQuarantineCheck(
  scope: MediaScope,
  base: PrismaClient = basePrisma,
): Promise<QuarantineAnswer> {
  // A clear answer stands only if no hold was raised in this process while it was being read: a
  // signal of another read can hold this conversation before its row commits. Asked again then, and
  // a check that keeps being overtaken answers undecided, which holds the file.
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = holdsVersionOf(scope);
    const answer = await checkOnce(scope, base);
    if (answer !== "clear" || holdsVersionOf(scope) === version) return answer;
  }
  return "unknown";
}

async function checkOnce(
  scope: MediaScope,
  base: PrismaClient,
): Promise<QuarantineAnswer> {
  if (conversationHeld(scope)) return "held";
  try {
    return await runScopedOn(base, sysCtx(scope.tenantId), async (db) => {
      const ref = await conversationRef(db, scope);
      // The process's holds first: one written meanwhile leaves the map only after its row
      // committed, so asking in this order never misses both.
      if (await heldUnrecorded(db, scope, ref)) return "held";
      if ((await activeQuarantineId(db, scope, ref)) !== null) return "held";
      // The sender and the conversation's mirrored contact disagree (a contact move, an older
      // message): held when either is, so neither identity clears the file for the other.
      if (ref?.mirror) {
        const mirror = { ...ref, ...ref.mirror };
        if (await heldUnrecorded(db, scope, mirror)) return "held";
        if ((await activeQuarantineId(db, scope, mirror)) !== null)
          return "held";
      }
      // A conversation whose sender is known neither to the mirror nor to the message cannot be
      // cleared while any contact of the instance is held: it may be that contact's. Undecided, it is
      // held as `unknown`. With the sender's id this is never reached for a mirrored contact.
      // A named sender is matched above by its ids, mirrored or not. Any episode of the instance
      // counts here, including one opened before its contact was mirrored, and so does any hold
      // kept in this process.
      if (
        scope.authorUnknown === true ||
        (ref?.contactId == null && scope.chatwootContactId == null)
      ) {
        const anyHold = [...unrecorded.values()].some(
          (h) =>
            h.source.tenantId === scope.tenantId &&
            h.source.instanceId === scope.instanceId,
        );
        if (anyHold) return "withheld";
        const anyHeld = await db.mediaQuarantine.findFirst({
          where: {
            tenantId: scope.tenantId,
            chatwootInstanceId: scope.instanceId,
            releasedAt: null,
          },
          select: { id: true },
        });
        if (anyHeld) return "withheld";
      }
      return "clear";
    });
  } catch {
    return "unknown";
  }
}

// The same answer as a yes or no: a check that cannot run answers HELD, so it lets no file through.
export async function isMediaQuarantined(
  scope: MediaScope,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  return (await mediaQuarantineCheck(scope, base)) !== "clear";
}

// The same question for the cross-inbox carry, which holds our conversation row: both holders count.
// `chatwootContactId` is the contact whose files the carry selected, asked beside the conversation's
// mirrored contact, so a mirror that moved meanwhile does not clear the files it picked.
export async function isConversationMediaQuarantined(
  tenantId: bigint,
  conversationDbId: bigint,
  base: PrismaClient = basePrisma,
  // Omitted: the conversation's own contact. Null: the carry selected files of ANY contact sender
  // (the case has no contact), so any quarantine in force on the instance holds the copy.
  chatwootContactId?: number | null,
): Promise<boolean> {
  let scope: MediaScope | null;
  try {
    scope = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const conv = await db.conversation.findFirst({
        where: { id: conversationDbId, tenantId },
        select: { chatwootInstanceId: true, chatwootConversationId: true },
      });
      return conv
        ? {
            tenantId,
            instanceId: conv.chatwootInstanceId,
            chatwootConversationId: conv.chatwootConversationId,
            chatwootContactId: chatwootContactId ?? undefined,
          }
        : null;
    });
  } catch {
    return true;
  }
  // A row that is gone cannot be told apart from a held one: the carry does not copy.
  if (scope === null) return true;
  if (await isMediaQuarantined(scope, base)) return true;
  if (chatwootContactId !== null) return false;
  return anyQuarantineOn(scope, base);
}

// Whether any quarantine is in force on the instance, in the database or held in this process. A
// lookup that fails answers yes.
async function anyQuarantineOn(
  scope: MediaScope,
  base: PrismaClient,
): Promise<boolean> {
  // A no stands only if no hold of the instance was raised while the database was asked, the same
  // rule as `mediaQuarantineCheck`: a hold raised meanwhile may not be a row yet.
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = holdsVersionOf(scope);
    const held = await anyQuarantineOnce(scope, base);
    if (held || holdsVersionOf(scope) === version) return held;
  }
  return true;
}

async function anyQuarantineOnce(
  scope: MediaScope,
  base: PrismaClient,
): Promise<boolean> {
  for (const h of unrecorded.values())
    if (
      h.source.tenantId === scope.tenantId &&
      h.source.instanceId === scope.instanceId
    )
      return true;
  try {
    const row = await runScopedOn(base, sysCtx(scope.tenantId), (db) =>
      db.mediaQuarantine.findFirst({
        where: {
          tenantId: scope.tenantId,
          chatwootInstanceId: scope.instanceId,
          releasedAt: null,
        },
        select: { id: true },
      }),
    );
    return row !== null;
  } catch {
    return true;
  }
}

// The Chatwoot instance of one of our conversation rows, or null when it cannot be read.
export async function instanceOfConversationRow(
  tenantId: bigint,
  conversationDbId: bigint,
  base: PrismaClient = basePrisma,
): Promise<bigint | null> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findFirst({
      where: { id: conversationDbId, tenantId },
      select: { chatwootInstanceId: true },
    }),
  );
  return row?.chatwootInstanceId ?? null;
}

// Whether a media quarantine covers any of these Chatwoot contacts: an episode naming one of them,
// held by its mirrored contact, or opened in a conversation the mirror gives one of them, or a hold
// kept in this process. Asked before a merge this app would make (the cross-inbox case), which is
// then not made. With no instance (a detached case), every account of the tenant is asked, which can
// only refuse more. A lookup that fails answers yes.
export async function quarantineBlocksMerge(
  params: {
    tenantId: bigint;
    instanceId: bigint | null;
    chatwootContactIds: number[];
  },
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  const { tenantId, instanceId, chatwootContactIds: ids } = params;
  const version = holdsVersionsOf(tenantId, instanceId);
  for (const h of unrecorded.values())
    if (
      h.source.tenantId === tenantId &&
      (instanceId === null || h.source.instanceId === instanceId)
    )
      return true;
  try {
    const rows = await runScopedOn(
      base,
      sysCtx(tenantId),
      (db) =>
        db.$queryRaw<Array<{ id: bigint }>>`
        SELECT mq.id FROM media_quarantines mq
         WHERE mq.tenant_id = ${tenantId}
           AND mq.released_at IS NULL
           AND (${instanceId}::bigint IS NULL OR mq.chatwoot_instance_id = ${instanceId}::bigint)
           AND (
             mq.chatwoot_contact_id = ANY(${ids}::int[])
             OR EXISTS (
               SELECT 1 FROM contacts ct
                WHERE ct.id = mq.contact_id
                  AND ct.chatwoot_contact_id = ANY(${ids}::int[]))
             OR EXISTS (
               SELECT 1 FROM conversations c
                 JOIN contacts ct ON ct.id = c.contact_id
                WHERE c.tenant_id = mq.tenant_id
                  AND c.chatwoot_instance_id = mq.chatwoot_instance_id
                  AND c.chatwoot_conversation_id = mq.chatwoot_conversation_id
                  AND ct.chatwoot_contact_id = ANY(${ids}::int[]))
           )
         LIMIT 1`,
    );
    // A hold raised while the lookup waited may not be a row yet: it refuses the merge too.
    return rows.length > 0 || holdsVersionsOf(tenantId, instanceId) !== version;
  } catch {
    return true;
  }
}

export interface QuarantineSource extends MediaScope {
  messageId: number;
  attachmentId: number | null;
  signal: ChildSafetySignal;
  provider: string;
}

export interface QuarantineOutcome {
  id: bigint;
  // False when a quarantine was already in force: the signal joins it, and nothing new is raised.
  created: boolean;
}

// The job that sends a new quarantine's response (handle.ts `mediaQuarantineResponseHandler`).
export const RESPONSE_JOB_KIND = "MEDIA_QUARANTINE_RESPONSE" as const;
export function responseJobKey(id: bigint): string {
  return `media-quarantine:${id}`;
}

// Puts the conversation's contact in quarantine and, in the same transaction, arms the job that
// sends its handoff, note and alert, so the row never exists without the response owed on it.
// Idempotent: a second signal while one is in force returns that one (`created: false`).
export async function quarantineMedia(
  source: QuarantineSource,
  base: PrismaClient = basePrisma,
  opts: {
    readingAgentId?: bigint | null;
    progress?: FallbackProgress;
  } = {},
): Promise<QuarantineOutcome> {
  return runScopedOn(base, sysCtx(source.tenantId), async (db) => {
    // SERIALIZED on the conversation first, a key that does not move when the mirror learns the
    // contact, then on the sender read under that lock: two signals of one conversation, or of two
    // conversations of one contact, open one quarantine. The partial unique index is the backstop.
    const conversationKey = `media-quarantine:${source.tenantId}:conversation:${source.instanceId}:${source.chatwootConversationId}`;
    return withEntityLock(db, conversationKey, async () => {
      const ref = await conversationRef(db, source);
      const create = async () => {
        const existing = await activeQuarantineId(db, source, ref, true);
        // An episode found for a named sender must cover it once this transaction commits. One of
        // this conversation whose sender was never known is bound to it (two signals racing under
        // different locks may bind it to the other sender first, and then this one is not covered).
        const covers = async (id: bigint): Promise<boolean> => {
          const contactId = ref?.contactId ?? null;
          const chatwootContactId = ref?.chatwootContactId ?? null;
          if (contactId === null && chatwootContactId === null) return true;
          await db.$executeRaw`
            UPDATE media_quarantines mq
               SET contact_id = ${contactId}::bigint,
                   chatwoot_contact_id = ${chatwootContactId}::int
             WHERE mq.id = ${id}
               AND mq.tenant_id = ${source.tenantId}
               AND mq.contact_id IS NULL
               AND mq.chatwoot_contact_id IS NULL
               AND (${contactId}::bigint IS NULL OR NOT EXISTS (
                 SELECT 1 FROM media_quarantines o
                  WHERE o.tenant_id = mq.tenant_id
                    AND o.contact_id = ${contactId}::bigint
                    AND o.released_at IS NULL))`;
          const row = await db.mediaQuarantine.findFirst({
            where: { id, tenantId: source.tenantId },
            select: { contactId: true, chatwootContactId: true },
          });
          if (!row) return false;
          if (contactId !== null && row.contactId === contactId) return true;
          if (
            chatwootContactId !== null &&
            row.chatwootContactId === chatwootContactId
          )
            return true;
          // A contact that already holds an episode of its own is covered by that one.
          if (contactId === null) return false;
          const own = await db.mediaQuarantine.findFirst({
            where: { tenantId: source.tenantId, contactId, releasedAt: null },
            select: { id: true },
          });
          return own !== null;
        };
        if (existing !== null && (await covers(existing))) {
          // What a fallback of this sender already did reaches the episode it joins, field by field.
          const p = opts.progress;
          for (const field of [
            "openAttemptedAt",
            "openedAt",
            "handedOffAt",
          ] as const) {
            const at = p?.[field];
            if (at)
              await db.mediaQuarantine.updateMany({
                where: {
                  id: existing,
                  tenantId: source.tenantId,
                  [field]: null,
                },
                data: { [field]: at },
              });
          }
          return { id: existing, created: false };
        }
        // A share lock on the account until commit: its removal checks for episodes in force under a
        // lock that waits for this one, so it never deletes the account past a new episode.
        const account = await db.$queryRaw<{ id: bigint }[]>`
          SELECT id FROM chatwoot_instances
           WHERE id = ${source.instanceId} AND tenant_id = ${source.tenantId} FOR SHARE`;
        // The account was removed meanwhile: no episode is recorded against an id that never comes
        // back, and the hold stays in this process, retried, as one not yet recorded.
        if (account.length === 0)
          throw new Error("media quarantine: the account is gone");
        const row = await db.mediaQuarantine.create({
          data: {
            tenantId: source.tenantId,
            chatwootInstanceId: source.instanceId,
            contactId: ref?.contactId ?? null,
            // The sender's Chatwoot id even when its contact is not mirrored: the instance-scoped id
            // is what another conversation of that sender is matched by meanwhile.
            chatwootContactId:
              ref?.chatwootContactId ?? source.chatwootContactId ?? null,
            conversationId: ref?.id ?? null,
            chatwootConversationId: source.chatwootConversationId,
            chatwootInboxId: ref?.chatwootInboxId ?? null,
            messageId: source.messageId,
            attachmentId: source.attachmentId,
            signal: source.signal,
            provider: source.provider,
            readingAgentId: opts.readingAgentId ?? null,
            openAttemptedAt: opts.progress?.openAttemptedAt ?? null,
            openedAt: opts.progress?.openedAt ?? null,
            handedOffAt: opts.progress?.handedOffAt ?? null,
          },
          select: { id: true },
        });
        await upsertJobRow(db, {
          tenantId: source.tenantId,
          kind: RESPONSE_JOB_KIND,
          dedupeKey: responseJobKey(row.id),
          runAt: new Date(),
          payload: { quarantineId: String(row.id) },
          rearm: "once",
        });
        return { id: row.id, created: true };
      };
      // Keyed by the sender's Chatwoot id, which names it before and after its contact is mirrored,
      // so two signals of one unmirrored sender in two conversations are serialized too.
      const senderKey =
        ref?.chatwootContactId != null
          ? `media-quarantine:${source.tenantId}:sender:${source.instanceId}:${ref.chatwootContactId}`
          : ref?.contactId != null
            ? `media-quarantine:${source.tenantId}:contact:${ref.contactId}`
            : null;
      return senderKey ? withEntityLock(db, senderKey, create) : create();
    });
  });
}

export interface MediaQuarantineView {
  id: string;
  chatwootInstanceId: string;
  contactId: string | null;
  chatwootContactId: number | null;
  conversationId: string | null;
  chatwootConversationId: number;
  chatwootInboxId: number | null;
  messageId: number;
  attachmentId: number | null;
  signal: string;
  provider: string;
  createdAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  // The contact's display name, for the console list. Null when the contact is gone or unnamed.
  contactName: string | null;
}

const VIEW_SELECT = {
  id: true,
  chatwootInstanceId: true,
  contactId: true,
  chatwootContactId: true,
  conversationId: true,
  chatwootConversationId: true,
  chatwootInboxId: true,
  messageId: true,
  attachmentId: true,
  signal: true,
  provider: true,
  createdAt: true,
  releasedAt: true,
  releasedBy: true,
} as const;

type ViewRow = Prisma.MediaQuarantineGetPayload<{
  select: typeof VIEW_SELECT;
}>;

function viewOf(row: ViewRow, names: Map<bigint, string | null>) {
  return {
    id: String(row.id),
    chatwootInstanceId: String(row.chatwootInstanceId),
    contactId: row.contactId === null ? null : String(row.contactId),
    chatwootContactId: row.chatwootContactId,
    conversationId:
      row.conversationId === null ? null : String(row.conversationId),
    chatwootConversationId: row.chatwootConversationId,
    chatwootInboxId: row.chatwootInboxId,
    messageId: row.messageId,
    attachmentId: row.attachmentId,
    signal: row.signal,
    provider: row.provider,
    createdAt: row.createdAt.toISOString(),
    releasedAt: row.releasedAt?.toISOString() ?? null,
    releasedBy: row.releasedBy,
    contactName:
      row.contactId === null ? null : (names.get(row.contactId) ?? null),
  } satisfies MediaQuarantineView;
}

export const MEDIA_QUARANTINE_PAGE = 100;

export interface MediaQuarantinePage {
  quarantines: MediaQuarantineView[];
  // The `before` that asks for the next, older page; null on the last one.
  nextBefore: string | null;
}

// The quarantines of the account, newest first, a page at a time: the ones in force, or every
// episode with `includeReleased`. `before` (an id the previous page returned) asks for older ones, so
// no episode is out of reach however many there are. Readable by every member.
export async function listMediaQuarantines(
  ctx: TenantContext,
  opts: { includeReleased?: boolean; before?: bigint } = {},
  base: PrismaClient = basePrisma,
): Promise<MediaQuarantinePage> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const found = await db.mediaQuarantine.findMany({
      where: {
        tenantId,
        ...(opts.includeReleased ? {} : { releasedAt: null }),
        ...(opts.before !== undefined ? { id: { lt: opts.before } } : {}),
      },
      orderBy: { id: "desc" },
      take: MEDIA_QUARANTINE_PAGE + 1,
      select: VIEW_SELECT,
    });
    const more = found.length > MEDIA_QUARANTINE_PAGE;
    if (more) found.pop();
    const rows = found;
    const contactIds = [
      ...new Set(
        rows.flatMap((r) => (r.contactId === null ? [] : [r.contactId])),
      ),
    ];
    const contacts =
      contactIds.length === 0
        ? []
        : await db.contact.findMany({
            where: { id: { in: contactIds } },
            select: { id: true, name: true },
          });
    const names = new Map(contacts.map((c) => [c.id, c.name]));
    const last = rows[rows.length - 1];
    return {
      quarantines: rows.map((r) => viewOf(r, names)),
      nextBefore: more && last ? String(last.id) : null,
    };
  });
}

function actorLabel(ctx: TenantContext): string | null {
  if (ctx.userId === null) return ctx.actorType ?? null;
  return ctx.actorType && ctx.actorType !== "user"
    ? `${ctx.actorType}:${ctx.userId}`
    : String(ctx.userId);
}

// Whether the release would change anything, for a preview: the row exists and is still in force.
export async function previewMediaQuarantineRelease(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ wouldChange: boolean; quarantine: MediaQuarantineView }> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const row = await db.mediaQuarantine.findFirst({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    if (!row) throw new NotFoundError("media quarantine not found");
    return {
      wouldChange: row.releasedAt === null,
      quarantine: viewOf(row, new Map()),
    };
  });
}

// Lifts a quarantine: the contact's next file is read again. On an episode already released it
// changes nothing and records nothing. Admin-only at every door (the routes enforce the role).
export async function releaseMediaQuarantine(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  at?: Date,
): Promise<MediaQuarantineView> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const row = await db.mediaQuarantine.findFirst({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    if (!row) throw new NotFoundError("media quarantine not found");
    if (row.releasedAt !== null) return viewOf(row, new Map());
    const now = at ?? new Date();
    const releasedBy = actorLabel(ctx);
    // Conditional on still being in force, so two releases at once record one.
    const { count } = await db.mediaQuarantine.updateMany({
      where: { id, tenantId, releasedAt: null },
      data: { releasedAt: now, releasedBy },
    });
    if (count === 1)
      await auditMutation(db, ctx, {
        action: "media_quarantine.release",
        target: `media_quarantine:${id}`,
        before: {
          releasedAt: null,
          contactId: row.contactId === null ? null : String(row.contactId),
          chatwootConversationId: row.chatwootConversationId,
          signal: row.signal,
        },
        after: { releasedAt: now.toISOString(), releasedBy },
      });
    const fresh = await db.mediaQuarantine.findFirstOrThrow({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    return viewOf(fresh, new Map());
  });
}
