// Answering the customer whose delivery a process death stranded, by running the DELIVERY PATH
// again: not a flush, since the delivery path's gates die with the process, and not a
// re-implementation of gates that decide AND act; re-firing their side effects is safe per gate. AT
// LEAST ONCE: a turn whose tools had fired fires them again, and the one refused replay is a control
// command (`/reset` deletes the memory thread), which an operator can retype. It never runs a turn
// beside a live one in this process: the in-memory turn-in-flight fence is asked first, safe under
// docs/deploy.md §4's single-replica invariant; a turn live on ANOTHER replica is a gap every module
// gating on it shares. Why each: docs/chatwoot.md, "Webhook receiver", on the delivery recovery.

import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { chatwootThreadId, resolveGraphThreadId } from "@/graph/checkpointer";
import { isTurnInFlight, reserveTurn } from "@/graph/inflight";
import type { RuntimeDeps } from "@/graph/runtime";
import { turnOwnsThread } from "@/graph/thread-claim";
import { parseDbId } from "@/lib/db-id";
import { isDatabaseUnavailable } from "@/lib/pool-retry";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  heldMediaRefusalCovers,
  writeMediaRefusalOn,
} from "@/modules/contact-auth/media-refusal";
import {
  announceFailedTurn,
  readDirectFence,
} from "@/modules/conversations/failure-note";
import { debounceDedupeKey } from "@/modules/debounce/service";
import {
  foreignReplyBoundary,
  type ReplyIdentity,
} from "@/modules/debounce/watermark";
import { writeFlowEvent } from "@/modules/flowlog/service";
import {
  type ClaimedJob,
  enqueueJob,
  type JobRowParams,
  upsertJobRow,
} from "@/modules/scheduler/service";
import {
  announceJobDeath,
  type JobResult,
  registerDeadLetterHandler,
  registerJobHandler,
} from "@/modules/scheduler/worker";
import {
  decideUnconfirmedRow,
  decisionLockKey,
  ensureUnconfirmedLine,
} from "./delivery-sweep";
import { agentBotChatwootId, loadChatwootClient } from "./instance";
import { maxIncomingId, parseChatwootMessages } from "./messages";
import {
  controlCommand,
  inboundTranscriptionOnUpdate,
  isNewIncomingMessage,
  normalizeChatwootEvent,
  parseLiveConversation,
  TURN_BEARING_EVENT,
} from "./normalize";
import { reconcileMirrorFromLive } from "./reconcile";
import { buildRecoveryPayload } from "./recover-payload";
import {
  hasPendingInboundMediaUpdate,
  type LateMediaOutcome,
  type LateProof,
  processChatwootDelivery,
} from "./webhook";

// How many recoveries one stranded row may ever get, counted by the ledger's `attempts`, which the
// claim in `processChatwootDelivery` writes. THREE is policy, not tuning. A bound exists because a
// recovery runs a real turn (model spend, side-effecting tools), and a row failing for a reason
// recovery cannot fix (a deleted conversation, a revoked token) would retry for the life of the
// install.
export const MAX_RECOVERY_ATTEMPTS = 3;

// How old a stranded delivery may be and still be answered automatically, from when the ledger row
// was RECEIVED. SIX HOURS is policy; a ceiling exists because a reply is a recovery only while the
// customer is plausibly waiting (later it is a stranger reopening a conversation, better left on the
// DEAD worklist), and because the delivery path replies FREE-FORM with no service-window check, which
// a stale recovery breaks: an official provider rejects the send outside 24h and the row ends
// PROCESSED with the customer unanswered. A ceiling well inside any window avoids a second copy of
// `proactiveSendMode` here. Not covered: an agent whose `serviceWindow.windowHours` is below this.
export const MAX_RECOVERY_AGE_MS = 6 * 60 * 60 * 1000;

// The ceiling for a REPLY on WhatsApp. NINETY MINUTES is policy: a WhatsApp customer writes for an
// answer now, and one that arrives hours later lands after they gave up or a person answered them.
export const WHATSAPP_RECOVERY_AGE_MS = 90 * 60 * 1000;

// The ceiling a stranded delivery is held to: the channel's, for a delivery that owes the customer a
// reply, and `MAX_RECOVERY_AGE_MS` for one that owes only memory, since the reason for the shorter
// one is a customer waiting. `channelType` is the inbox's Chatwoot channel; null means not known.
export function recoveryAgeCeilingMs(
  row: Parameters<typeof owesAReply>[0],
  channelType: string | null,
): number {
  return owesAReply(row) && channelType === "Channel::Whatsapp"
    ? WHATSAPP_RECOVERY_AGE_MS
    : MAX_RECOVERY_AGE_MS;
}

// How long to wait before asking again about a conversation that was BUSY. A minute: long enough
// that a short turn is over, short enough that a customer's second stranded message is not left
// behind the first one for a scheduler interval. Nothing measures a turn's length (there is no
// timeout on the model call or the tools), so this is a cadence, not an estimate of one.
const BUSY_RETRY_MS = 60_000;

// Conversations with a recovery running IN THIS PROCESS, so a second one defers instead of starting
// a turn beside the first. The row CAS serializes one ROW, but two stranded messages are two DEAD
// rows claimed in the same tick, and `isTurnInFlight` cannot answer for them (a turn marks itself
// deep in `runAgentTurn`, several awaits after this check). Checked and added with NO AWAIT BETWEEN,
// which makes it a claim: the first to resume owns the conversation. Process-local like the Map
// behind `isTurnInFlight` (../../graph/inflight.ts); what crosses replicas is the turn's own claim on
// the thread's row, asked by the fence just before the handoff.
const recovering = new Set<string>();

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Four outcomes because the caller has four things to do, and a narrower union would make it guess.
// The scheduler's vocabulary is what they are FOR: three of them are `done` and one is `fail`, and
// collapsing any of the three into the one would either burn a retry budget on work somebody else
// already did, or retry forever on work nobody can do.
export type RecoveryOutcome =
  // The delivery path ran. Whether it ANSWERED is the delivery path's business: the gates it applies
  // may consume the message deliberately, and that is a recovery that worked.
  | "recovered"
  // The delivery path closed a late voice note because a turn already covered its message: no loss
  // to close, so no closing line and no count toward the recovery rate. Done, like `recovered`.
  | "covered"
  // The same for a late voice note closed on a decision: nothing left to remember, or a reading
  // decided without words (a refusal, transcription switched off).
  | "decided"
  // The last attempt closed a late voice note on its marker, the words lost: done, with a closing
  // line that names the loss (the memory line beside it pages) instead of a recovery.
  | "media_unread"
  // The row is not ours to recover: it is no longer DEAD, or another pass won the claim between the
  // read and the CAS. Somebody else is doing this work, so there is nothing to retry.
  | "superseded"
  // The conversation is BUSY: a turn is live on it, or another recovery holds it. Transient by
  // construction and on a timescale nothing here controls: a turn is deliberately unbounded, which
  // is why the sweep waits thirty minutes before calling one abandoned.
  | "deferred"
  // The Chatwoot account could not be READ, or answered with a snapshot that cannot be trusted.
  // Repairable by an operator, and durable until they do it, which is what makes it a different
  // answer from `deferred`: one is waited out, the other has to be given up on eventually.
  | "unreachable"
  // A late voice note's reading gave no answer (the provider, the file, the gate's endpoint, the reader
  // election or the refusal mark): retried like `unreachable`, under its own reason, since the account
  // itself was read.
  | "media_undecided"
  // The row cannot be recovered, ever, and stays DEAD. Its message remains in the operator's
  // worklist, which is the honest place for it.
  | "unrecoverable"
  // The replayed turn sent something Chatwoot refused and could not be asked about, so it may have
  // landed. The row stays DEAD and the conversation carries the badge that says so: not retried (it
  // would answer twice) and not announced as unanswered (the team would answer twice).
  | "unconfirmed";

export interface RecoverStrandedDeliveryParams {
  tenantId: bigint;
  deliveryRowId: bigint;
  base?: PrismaClient;
  deps?: RuntimeDeps;
  // Injectable clock, for the age ceiling. A test that has to make a row genuinely six hours old is
  // a test that seeds a timestamp and hopes; this makes the boundary askable directly.
  now?: Date;
}

// The turn outcomes that SETTLE the message: nobody is owed a reply and the row may leave the
// worklist; anything else keeps it. A SET rather than the runtime's union, so a new outcome lands on
// the safe side without anyone coming back. Settled is not answered: `posted`, `taken-over` (a human
// holds it), `answered-elsewhere` (a person already replied), `blocked` (the operator's silent
// guardrail; unlike `empty`, a re-run reproduces it), `posted-partial` (the turn's CAS already moved
// the watermark, so a re-run posts nothing; the missing half goes to `notePartialDelivery`) and
// `taken-over-unread` (the receiver throws when it cannot arm the ingestion, so this alone means the
// message is kept). Why each: docs/chatwoot.md, "Mirror sync".
const TURN_SETTLED = new Set([
  "posted",
  "posted-partial",
  "taken-over",
  "answered-elsewhere",
  "blocked",
  "taken-over-unread",
]);

export async function recoverStrandedDelivery(
  params: RecoverStrandedDeliveryParams,
): Promise<RecoveryOutcome> {
  const base = params.base ?? basePrisma;
  const row = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
    db.chatwootWebhookDelivery.findUnique({
      where: { id: params.deliveryRowId },
      select: {
        id: true,
        // The id an operator reads, and the one the sweep's loss line named. Carried so the closing
        // line below can be tied to that one.
        deliveryId: true,
        chatwootInstanceId: true,
        status: true,
        attempts: true,
        receivedAt: true,
        // NOTE: which event the delivery carried, so the rebuild reproduces it instead of asserting
        // one: a customer message's creation or the `message_updated` carrying its transcription.
        // Rebuilt as a creation, the second would drive a turn and answer an answered message again.
        event: true,
        conversationId: true,
        inboundMessageId: true,
        // NOTE: which route this delivery arrived on, so the recovery re-runs the same one. For an
        // OBSERVER's delivery the inbox names no responder, so the identity derived below is null and
        // the re-run would resolve no runtime and lose the message the observer's ingestion owed. The
        // takeover recovery reads the column for the neighbouring reason: two routes, two answers.
        routeAgentBotId: true,
        routeObserved: true,
        // NOTE: the world the message arrived in: the inbox's binding generation at receipt, written
        // by the INSERT rather than the claim, so it is readable on the rows that stranded before a
        // role was stated.
        bindingGeneration: true,
        // NOTE: what that pass owed: true where the receiver decided no turn would run before arming
        // the ingestion that then failed, the one fact the replay cannot re-derive (everything else it
        // rebuilds describes the conversation NOW).
        owesMemoryOnly: true,
        // NOTE: and the scope that pass would have settled with, derived from who held the
        // conversation: rebuilt now, it would describe ownership as it stands and not the stand-down
        // being replayed.
        settleScopedToThisDelivery: true,
        // NOTE: whether a send that could not be confirmed marked it (asked in `runRecovery`).
        sendUnconfirmedAt: true,
        // NOTE: how an update of a voice note arrived, which its REST rebuild cannot tell.
        lateMediaUnread: true,
        // NOTE: whether that note's first actual reading already decided the row owes it.
        lateMediaOwed: true,
        // NOTE: the body such an update keeps while owed, read only for the contact's pairing.
        payload: true,
      },
    }),
  );
  // Gone, or already taken back by something else. Not a failure: the claim below would have said
  // the same thing, and saying it here spends no network.
  if (row?.status !== "DEAD") return "superseded";

  // NOTE: a row the sweep reported without ids is one an older build wrote, and there is nothing to
  // rebuild a body from. It stays DEAD and stays in the worklist. Re-asked here rather than trusted
  // from the arming site: the row is only readable now, and the arming build may not have asked.
  if (!isRecoverableStrand(row)) return "unrecoverable";
  // NOTE: given up on, and said out loud: this is the one refusal that ends a recovery which was
  // really trying (most often a turn that kept throwing, routed to `unreachable` so the job backs
  // off). That backoff never reaches the scheduler's dead-letter line, since this cap is the lower of
  // the two and fires first, so this line plus the DEAD row is the operator's whole record.
  if (row.attempts >= MAX_RECOVERY_ATTEMPTS) {
    logger.warn(
      "chatwoot recovery: %s has spent its %d attempts and is given up on (conversation %s); the row stays DEAD",
      row.deliveryId,
      MAX_RECOVERY_ATTEMPTS,
      row.conversationId ?? "unknown",
    );
    return "unrecoverable";
  }

  // Too late to be a recovery. Asked before any network, on the row's own receipt.
  const now = params.now ?? new Date();
  const age = now.getTime() - row.receivedAt.getTime();
  if (age > MAX_RECOVERY_AGE_MS) return "unrecoverable";

  const instanceId = row.chatwootInstanceId;
  const conversationId = row.conversationId;
  const messageId = row.inboundMessageId;
  const threadId = chatwootThreadId(
    params.tenantId,
    instanceId,
    conversationId,
  );

  // Both fences are about the CONVERSATION rather than the row, and for one reason: two deliveries
  // for one conversation are two rows, so the row CAS says nothing about them. The first covers a
  // turn already running; the second covers the recovery of the OTHER row, which the scheduler
  // claims in the very same tick.
  if (isTurnInFlight(threadId) || recovering.has(threadId)) return "deferred";
  recovering.add(threadId);
  try {
    return await runRecovery({
      ...params,
      base,
      row,
      instanceId,
      conversationId,
      messageId,
      now,
    });
  } finally {
    recovering.delete(threadId);
  }
}

interface LoadedRow {
  id: bigint;
  deliveryId: string;
  attempts: number;
  // The Chatwoot event name this delivery carried, replayed verbatim.
  event: string;
  // When the delivery was RECEIVED, which is what a binding is compared against: a row created after
  // it says nothing about the route the message arrived on.
  receivedAt: Date;
  // The route this delivery arrived on, so the re-run takes the same one: an observer's route
  // resolves from nothing else. Null on a row an older build wrote.
  routeAgentBotId: number | null;
  // Whether that route was the OBSERVER's, as the receiver recorded it. Null = never asked.
  routeObserved: boolean | null;
  // The inbox's binding generation when this delivery was received. Null on a row an older build
  // wrote, on a payload that named no inbox, and where the read failed: all three mean "this row
  // cannot say", never generation zero.
  bindingGeneration: number | null;
  // Whether the pass that stranded owed memory and nothing else, as the receiver wrote it before
  // arming. Null on a row an older build wrote and on one whose pass did run a turn: both read as
  // "this row cannot say", and the replay falls back to the event and the role.
  owesMemoryOnly: boolean | null;
  // How wide that pass would have settled. Null reads as "this row cannot say" and leaves the scope to
  // be derived from ownership now.
  settleScopedToThisDelivery: boolean | null;
  // When a send that could not be confirmed marked it. Null = nothing did.
  sendUnconfirmedAt: Date | null;
  // How an update of a voice note arrived: true unread, false with its words. Null on any other
  // delivery and on a row an older build wrote, read as "not known to have arrived unread".
  lateMediaUnread: boolean | null;
  lateMediaOwed: boolean | null;
  // The encrypted body the ack stored, kept by a late voice note's row until it settles.
  payload: string | null;
}

// Putting the row back: the compensating write both failure roads below take, retried (the failure
// guarded against is a transient database blip) and bounded, with the log as the last word. A row
// that MOVED was taken by something else, which is fine; a write that FAILED leaves the row where the
// delivery path put it, and `PROCESSED`, unlike `PROCESSING`, is never swept again, so the caller
// says so at `error`. Not fenced: a handler merely STALLED past the sweep's threshold can still
// settle its row `PROCESSED` by id over one restored here, as it would with no recovery (why that
// write has no CAS: ./webhook.ts). A later recovery then reads a row that is no longer `DEAD` and
// refuses before claiming anything.
export async function putRowBack(params: {
  base: PrismaClient;
  tenantId: bigint;
  rowId: bigint;
  from: "PROCESSING" | "PROCESSED";
  sleep?: (ms: number) => Promise<void>;
  // A late note's refusal this process holds unwritten: written with the put-back, or no put-back.
  heldRefusal?: { conversationDbId: bigint; messageId: number } | null;
}): Promise<"restored" | "moved" | "failed"> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0)
      await (params.sleep ?? ((ms: number) => Bun.sleep(ms)))(100 * attempt);
    try {
      const { count } = await runScopedOn(
        params.base,
        sysCtx(params.tenantId),
        async (db) => {
          const moved = await db.chatwootWebhookDelivery.updateMany({
            where: { id: params.rowId, status: params.from },
            data: { status: "DEAD" },
          });
          const held = params.heldRefusal;
          if (moved.count === 1 && held)
            await writeMediaRefusalOn(
              db,
              params.tenantId,
              held.conversationDbId,
              held.messageId,
            );
          return moved;
        },
      );
      return count === 1 ? "restored" : "moved";
    } catch (err) {
      lastErr = err;
    }
  }
  logger.error(
    "chatwoot recovery: could not put delivery row %s back to DEAD from %s: %s",
    params.rowId,
    params.from,
    lastErr instanceof Error ? lastErr.message : String(lastErr),
  );
  return "failed";
}

// A replay whose send could not be confirmed, whose row the delivery path did not put back itself: the
// row is marked first (`sendUnconfirmedAt`) and only then made claimable again, so a retried job ends
// on the doubt instead of replaying a send that may have landed. Put back only from PROCESSING: a row
// the sweep already returned to DEAD is marked where it is, and one another write closed meanwhile (an
// answer, or a handler stalled past the sweep that closed it by id before the doubt existed) keeps
// that close, the mark and its line telling the operator. A mark that cannot be written leaves the row
// where it is, said at `error`.
async function markAndPutBack(
  tenantId: bigint,
  row: LoadedRow,
  conversationRowId: bigint | undefined,
  base: PrismaClient,
  sleep?: (ms: number) => Promise<void>,
): Promise<"restored" | "moved" | "failed" | "unmarked"> {
  const marked = await decideUnconfirmedRow(
    {
      tenantId,
      conversationRowId: conversationRowId ?? null,
      deliveryRowId: row.id,
      base,
    },
    ["DEAD", "PROCESSING", "PROCESSED"],
  ).catch((err) => {
    logger.error(
      "chatwoot recovery: %s waits on a send that could not be confirmed and could not be marked so; left where the delivery path put it: %s",
      row.deliveryId,
      err instanceof Error ? err.message : String(err),
    );
    return "failed" as const;
  });
  if (marked === "failed") return "unmarked";
  if (marked === "absent") return "moved";
  return putRowBack({
    base,
    tenantId,
    rowId: row.id,
    from: "PROCESSING",
    sleep,
  });
}

async function runRecovery(params: {
  tenantId: bigint;
  base: PrismaClient;
  deps?: RuntimeDeps;
  row: LoadedRow;
  instanceId: bigint;
  conversationId: number;
  messageId: number;
  now: Date;
}): Promise<RecoveryOutcome> {
  const { base, row, instanceId, conversationId, messageId } = params;
  // Whether this replay could post a reply, which decides three reads and refusals below. It
  // cannot on an OBSERVER's route (it posts nothing by construction), on a `message_updated` (no turn
  // anywhere, so memory only), or where the stranded pass owed memory only because a person held the
  // conversation or a gate had silenced the message; that last one is read off the row, where the
  // receiver wrote it, since the conversation read here may be back with the bot by now. Where no
  // reply is coming, the newest page and the freshness fence (which reasons about a reply arriving
  // late) are neither asked nor paid for. Decided off the ledger's event rather than the rebuild,
  // because the rebuild is two REST reads further down and one of them is what this decides.

  const conv = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
    db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: params.tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: {
        // The mirror's own row id, for filing the closing line against the conversation, the same
        // place the sweep filed the loss it closes.
        id: true,
        contactInboxId: true,
        // The one field the live read cannot answer (see recover-payload.ts).
        redirectOriginDisplayId: true,
        chatwootRedirectOriginAt: true,
        status: true,
        assigneeType: true,
        assigneeId: true,
        assigneeName: true,
        inbox: {
          select: {
            id: true,
            chatwootInboxId: true,
            name: true,
            agentId: true,
            channelType: true,
          },
        },
      },
    }),
  );
  // ...and an observer's role the row never stated, where the evidence states it: an observer's replay
  // posts nothing, so the reply-only reads and refusals below (the newest page, the freshness fence)
  // must not end the recovery of its append. Read off the MIRROR's inbox, the one the route is
  // re-derived against below.
  let roleRow = {
    ...row,
    routeObserved:
      row.routeObserved ??
      (row.routeAgentBotId !== null &&
      conv?.inbox?.id != null &&
      (await observedByEvidence({
        tenantId: params.tenantId,
        instanceId,
        routeBotId: row.routeAgentBotId,
        inboxDbId: conv.inbox.id,
        receivedAt: row.receivedAt,
        holders: [conv],
        base,
      }))
        ? true
        : null),
  };
  // Decided already: marked by a turn whose send could not be confirmed (`sendUnconfirmedAt`), where a
  // replay would answer twice if that send landed. Read off the row, never the flow log, and asked
  // before any network. A decided row is not replayed: it stays DEAD for the operator, and the job
  // ends on the decision it already has. A replay that posts nothing (an observer's, as the role is
  // read just above, one that owes memory only, a transcription) still owes its ingestion and goes on.
  if (row.sendUnconfirmedAt !== null && owesAReply(roleRow))
    return "superseded";
  let replayPosts = owesAReply(roleRow);
  // NOTE: a conversation with no mirror row is still recovered. The mirror failing is how a first
  // message strands, so those are exactly the customers this exists for. Everything below reads the
  // conversation from Chatwoot; the mirror row is created by the delivery path from the rebuilt body,
  // and the one field only a webhook carries (the contact's pairing) is inherited, see
  // `pairingOfContact`.

  // Two reads off the account. The conversation's state cannot come from the mirror: the
  // delivery that would have mirrored this message is the one that died. An incoming message on a
  // `resolved` conversation reopens it (`pending` on a bot inbox, `open` otherwise) while the mirror
  // still says `resolved`, and a stale `resolved` in the body makes `shouldBotHandle` refuse, the row
  // PROCESSED and the customer never answered. The live snapshot goes through
  // `reconcileMirrorFromLive`, which REPAIRS the mirror under the webhook's ordering rule (a webhook
  // committed in between still outranks it), and its row is what the body is built from. The message
  // read is the one thing no mirror holds; `before` anchors the page that ENDS at this id.
  let raw: unknown;
  let recent: ReturnType<typeof parseChatwootMessages> = [];
  // What the catch-up read below found past the stranded message, when it was asked.
  let caughtUp: ReturnType<typeof parseChatwootMessages> = [];
  let live: ReturnType<typeof parseLiveConversation> = null;
  let liveRaw: unknown = null;
  let canHandOverByRoute = false;
  let reconciled: Awaited<ReturnType<typeof reconcileMirrorFromLive>> | null =
    null;
  try {
    const client = await loadChatwootClient(params.tenantId, instanceId, {
      base,
      // The same seam every other caller uses, so a test drives a fake account rather than mocking
      // the module.
      ...(params.deps?.makeClient
        ? { makeClient: params.deps.makeClient }
        : {}),
    });
    liveRaw = await client.getConversation(conversationId);
    live = parseLiveConversation(liveRaw);
    // NOTE: applied immediately, before the two message reads: a snapshot is evidence about the
    // instant it was READ. The reconcile falls back to `last_activity_at` where versions are missing,
    // and that fallback cannot see a handoff or a resolve, so held across two round trips a takeover
    // committed inside them would be walked back by this older bot-owned snapshot and the rebuilt
    // delivery would answer over the human. The other callers (../../graph/nudge.ts, the console's
    // buttons) also reconcile in consecutive statements.
    reconciled = live
      ? await reconcileMirrorFromLive({
          tenantId: params.tenantId,
          instanceId,
          conversationId,
          live,
          base,
        })
      : null;
    // The observer's role again where the mirror named no inbox to derive it from above: the live
    // conversation names one, and it is read before the ceiling and the newest page, the two checks
    // only a reply owes.
    const liveInboxId =
      liveRaw !== null &&
      typeof liveRaw === "object" &&
      typeof (liveRaw as { inbox_id?: unknown }).inbox_id === "number"
        ? (liveRaw as { inbox_id: number }).inbox_id
        : null;
    if (
      roleRow.routeObserved === null &&
      row.routeAgentBotId !== null &&
      conv?.inbox == null &&
      liveInboxId !== null
    ) {
      const liveInbox = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
        db.inbox.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootInboxId: {
              tenantId: params.tenantId,
              chatwootInstanceId: instanceId,
              chatwootInboxId: liveInboxId,
            },
          },
          select: { id: true },
        }),
      );
      if (
        liveInbox !== null &&
        (await observedByEvidence({
          tenantId: params.tenantId,
          instanceId,
          routeBotId: row.routeAgentBotId,
          inboxDbId: liveInbox.id,
          receivedAt: row.receivedAt,
          holders: [conv, live],
          base,
        }))
      ) {
        roleRow = { ...row, routeObserved: true };
        replayPosts = owesAReply(roleRow);
      }
    }
    // NOTE: the channel's ceiling, on the row's receipt: the mirror's inbox, or the channel the live
    // conversation names when the mirror has none. A refusal ends with the conversation handed to the
    // team, which works without a mirror row too (`announceFailedTurn` takes the route's persona).
    // Asked after the reconcile, so the mirror the hand-over reads is current. Not on a snapshot that
    // did not parse: nothing was reconciled, and the guard below retries it as `unreachable`.
    // Asked once, here, for both ceiling checks below: with no mirror inbox the hand-over posts as the
    // route's persona, so the live channel may shorten the ceiling only when that persona exists.
    canHandOverByRoute = conv?.inbox
      ? false
      : await routeHasPersona(params.tenantId, instanceId, row, base);
    if (
      live !== null &&
      params.now.getTime() - row.receivedAt.getTime() >
        recoveryAgeCeilingMs(
          roleRow,
          handOverChannel(conv?.inbox, canHandOverByRoute, liveRaw),
        )
    ) {
      logger.warn(
        "chatwoot recovery: %s is past its channel's ceiling (conversation %d); left DEAD",
        row.deliveryId,
        conversationId,
      );
      return "unrecoverable";
    }
    raw = await client.getMessages(conversationId, { before: messageId + 1 });
    // NOTE: a reaction the anchored page cannot carry. The fork pages by the messages that are not
    // reactions and keeps a reaction only when its target is in the same page of the same
    // conversation, so a reaction to an older message is on no `before` page and would read as
    // deleted. The catch-up read lists by id with no such window.
    if (findRawMessage(raw, messageId) === null) {
      const caught = await client.getMessages(conversationId, {
        after: messageId - 1,
      });
      if (findRawMessage(caught, messageId) !== null) {
        raw = caught;
        caughtUp = parseChatwootMessages(caught);
      }
    }
    // NOTE: the NEWEST page, unanchored, answers whether the customer has written again since: the
    // anchored page ends at the stranded message, and the newest page need not contain it (the
    // default page holds 20). Not fetched on a replay that posts nothing, the only reader of this
    // page: an observation or a memory append is not an answer, and a failed read here would return
    // `unreachable` and spend the budget over a page nothing reads. What the catch-up read found
    // counts too: a newer reaction the default page leaves out is still the customer writing again.
    // A read that came back FULL is refused below before it is trusted as coverage.
    recent = replayPosts
      ? mergeById(
          parseChatwootMessages(await client.getMessages(conversationId)),
          caughtUp,
        )
      : [];
  } catch (e) {
    // NOTE: the mirror's reconcile runs inside this block too, so a database with no free connection
    // lands here. That is not the account: it is waited out like a busy conversation, without
    // spending the budget that gives up on an account nobody repairs.
    if (isDatabaseUnavailable(e)) {
      logger.warn(
        "chatwoot recovery: the database had no free connection while reading conversation %d (delivery=%s); retrying later",
        conversationId,
        String(row.id),
      );
      return "deferred";
    }
    // The account is unreachable or the token no longer works. Both are repairable by an operator,
    // so this is a DEFERRAL rather than a verdict: the row keeps its attempt budget and the next
    // pass tries again.
    logger.warn(
      "chatwoot recovery: could not read conversation %d (delivery=%s): %s",
      conversationId,
      String(row.id),
      e instanceof Error ? e.message : String(e),
    );
    return "unreachable";
  }
  // Unreadable rather than absent: `parseLiveConversation` returns null for a snapshot it cannot
  // trust (no status, or an AgentBot assignee with no id: unverifiable ownership). Deferring is
  // what the live gate does with the same answer, and for the same reason: proceeding would mean
  // falling back to the mirror, which is the value this read exists to distrust.
  if (!live) {
    logger.warn(
      "chatwoot recovery: conversation %d did not parse as a live snapshot (delivery=%s)",
      conversationId,
      String(row.id),
    );
    return "unreachable";
  }
  // NOTE: with no mirror row, the live read is the only statement of who holds the conversation, and a
  // snapshot with no `meta` says nothing about it: its null assignee would be stated below as
  // unassigned, and a `pending` conversation would pass the ownership gate with its holder unknown.
  if (conv === null && !live.assigneeStated) {
    logger.warn(
      "chatwoot recovery: conversation %d is not mirrored and Chatwoot did not state who holds it (delivery=%s)",
      conversationId,
      String(row.id),
    );
    return "unreachable";
  }
  // The row AFTER the reconcile, which is the truth in both directions: the live snapshot where it
  // won, and whatever outranked it where it lost. Null only if the mirror row vanished between the
  // two reads, and the row read above is then the best thing left.
  //
  // Read from the reconcile above rather than re-read here, so what the body states is the row that
  // call decided; a second read would answer about a different moment, and the two message reads
  // sit between them.
  const state = reconciled?.state ??
    conv ?? {
      status: live.status,
      assigneeType: live.assigneeType,
      assigneeId: live.assigneeId,
      assigneeName: live.assigneeName,
    };

  // NOTE: the page has to reach back to the message: twenty outgoing or activity messages since the
  // strand would push a newer CUSTOMER message off the newest page, and this would replay a message
  // the customer has passed. Not reaching back means the conversation moved more than a page since,
  // which a later attempt does not walk back; an EMPTY page is a degraded read instead. Only where the
  // replay would answer: an observer's or a transcription replay owes the words reaching memory, and
  // an ingest job carries its own message only, so a newer message does not cover this one and
  // refusing it would lose the words for good.
  if (replayPosts) {
    // NOTE: a FULL catch-up read (a hundred messages at or past this one) stops short of the newest
    // page and cannot say what sits in the gap: merged as coverage it would hide a newer message
    // there, discarded it would hide the newer reactions it carried. Either way the message is a
    // hundred behind, further than the page rule below answers, so it is not answered.
    if (caughtUp.length >= CATCH_UP_PAGE) {
      logger.info(
        "chatwoot recovery: %s has a full catch-up read behind it on conversation %d; not answered",
        row.deliveryId,
        conversationId,
      );
      return "unrecoverable";
    }
    const oldestSeen = recent.reduce<number | null>(
      (a, m) => (a === null || m.id < a ? m.id : a),
      null,
    );
    if (oldestSeen === null) {
      logger.warn(
        "chatwoot recovery: %s got an empty newest page on conversation %d; the REST read is degraded",
        row.deliveryId,
        conversationId,
      );
      return "unreachable";
    }
    if (oldestSeen > messageId) {
      logger.info(
        "chatwoot recovery: %s is more than a page behind on conversation %d; not answered",
        row.deliveryId,
        conversationId,
      );
      return "unrecoverable";
    }
    // A customer who wrote again cannot be answered about the older message. Live,
    // `shouldPost` withholds the reply and the newer message's delivery carries it; for a recovery
    // that delivery already ran and answered the newer message only (a direct turn feeds the graph
    // its OWN trigger text), so the replay would spend a model call, post nothing and close the loss
    // falsely. Asked HERE, before the claim, as `unrecoverable` (a newer message never un-arrives),
    // through `maxIncomingId`, the delivery path's own predicate: an away message or an operator's
    // note moves the conversation forward without answering anything.
    const newest = maxIncomingId(recent, messageId);
    if (newest > messageId) {
      // Which of the two cases, said out loud, because they read the same from the row and an
      // operator does different things about them. The newer message's delivery is NOT dead: it ran
      // or is running and carries the reply. Or its row is DEAD TOO, a stranded BURST: the newest
      // row's recovery answers the conversation, and this older message's TEXT never reaches a model
      // (a direct turn carries its own trigger text), so this row stays DEAD on the operator's page,
      // their only signal. Recovering a burst together is the flush's job, not this module's.
      const covering = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
        db.chatwootWebhookDelivery.findFirst({
          where: {
            tenantId: params.tenantId,
            chatwootInstanceId: instanceId,
            conversationId,
            inboundMessageId: newest,
          },
          select: { status: true },
        }),
      );
      logger.info(
        "chatwoot recovery: %s is behind message %d on conversation %d; not answered (%s)",
        row.deliveryId,
        newest,
        conversationId,
        covering?.status === "DEAD"
          ? "that message is stranded too, so this one is part of a burst its own recovery answers"
          : `that message's delivery is ${covering?.status ?? "not in the ledger"}`,
      );
      return "unrecoverable";
    }
  }

  const message = findRawMessage(raw, messageId);
  // Chatwoot no longer has the message: deleted, or the conversation was. There is nothing to
  // answer, and no number of retries will change that.
  if (!message) return "unrecoverable";

  // The route comes from the MESSAGE rather than the mirror. `Conversation.inboxId` is null
  // for a conversation whose first mirrored event named no inbox, and the delivery that would have
  // taught it one is the row being recovered; a body with no `inbox_id` makes `runAgentTurn` return
  // "skipped", closing the loss with the customer still waiting. Every message the index serializes
  // renders its OWN `inbox_id` (the fork's `_message.json.jbuilder`), which is what
  // `Message#webhook_data` builds the body's `inbox` from; the mirror is the fallback. Not a stale
  // route: a conversation never changes inbox (docs/chatwoot.md, "Known limitations"), so the two
  // readings can differ only by one being absent.
  const routeInboxId =
    typeof message.inbox_id === "number"
      ? message.inbox_id
      : (conv?.inbox?.chatwootInboxId ?? null);
  // Neither reading can name the route. The rebuild is degraded, and closing the row on it would be
  // the failure above with an extra step. `unreachable` for the same reason a degraded message shape
  // is: the account answered with something unusable, which the next attempt may not.
  if (routeInboxId === null) {
    logger.warn(
      "chatwoot recovery: %s names no inbox on either reading (conversation %d); the REST read is degraded",
      row.deliveryId,
      conversationId,
    );
    return "unreachable";
  }
  // The local row for THAT inbox, where the bound agent, its mode and the name live. Always
  // re-read, never the snapshot loaded with the conversation: an operator can rebind the same inbox
  // during the two REST reads, and the stale persona's bot would make the ownership gate consume the
  // message without replying. The agent's MODE comes in the same scoped transaction, because whether
  // a control command is ACTIVE is that mode, and binding and mode must answer about one moment.
  const route = await runScopedOn(base, sysCtx(params.tenantId), async (db) => {
    const found = await db.inbox.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootInboxId: {
          tenantId: params.tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: routeInboxId,
        },
      },
      select: {
        id: true,
        chatwootInboxId: true,
        name: true,
        agentId: true,
        // When THIS binding was made. A role the row never stated cannot be read off a binding
        // younger than the delivery; see the refusal below.
        responderBoundAt: true,
        // NOTE: ...and whether any binding has moved since, which the stamp above cannot answer: an
        // observer attached or detached leaves `responderBoundAt` where it was.
        bindingGeneration: true,
      },
    });
    const agent =
      found?.agentId == null
        ? null
        : await db.agent.findUnique({
            where: { id: found.agentId },
            select: { mode: true },
          });
    return { inbox: found, mode: agent?.mode ?? null };
  });
  const inbox = route.inbox;
  const agentId = inbox?.agentId ?? null;
  const agentMode = route.mode;

  // The route's role, as the receiver recorded it. An observer's delivery is nameable by
  // nothing else (the inbox names the responder, or nobody), and nothing after the fact can answer:
  // the observer row is written only once Chatwoot agrees, and a binding that moved since is about a
  // different moment. A row with no role takes the inbox's own derivation. A Chatwoot bot id is
  // mutable, so it is checked against the bot rows: an observer bot re-provisioned since would
  // resolve no runtime and consume the message, so the row is left DEAD for an operator instead.
  let observerRouteBotId: number | null = null;
  const routeBotId = row.routeAgentBotId;
  if (row.routeObserved === true && routeBotId !== null) {
    const known = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
      db.chatwootAgentBot.findFirst({
        where: {
          tenantId: params.tenantId,
          chatwootInstanceId: instanceId,
          chatwootAgentBotId: routeBotId,
        },
        select: { id: true },
      }),
    );
    if (known === null) {
      logger.warn(
        "chatwoot recovery: %s arrived on observer bot %d, which no persona of ours carries any more; not replayed",
        row.deliveryId,
        routeBotId,
      );
      return "unrecoverable";
    }
    observerRouteBotId = routeBotId;
  }
  // A role the receiver never stated, recovered from what survives the way the human-reply recovery
  // does (./recover-human-reply.ts): the bot the delivery arrived on belongs to an agent whose
  // observer row on this inbox is OLDER than the delivery, and the conversation is not held by that
  // bot (a held conversation takes the responder's path live). One agent cannot both answer and
  // watch an inbox, so that route was an observer's, and replaying it as one answers nothing. It
  // matters beside other watchers: one that left the append to this route's agent, the memory owner,
  // trusts a delivery that stranded before its claim to come back here (docs/chatwoot.md).
  if (
    row.routeObserved === null &&
    routeBotId !== null &&
    inbox !== null &&
    (await observedByEvidence({
      tenantId: params.tenantId,
      instanceId,
      routeBotId,
      inboxDbId: inbox.id,
      receivedAt: row.receivedAt,
      holders: [conv, live, reconciled?.state],
      base,
    }))
  ) {
    observerRouteBotId = routeBotId;
    // NOTE: ...derived only here when the mirror named no inbox above: from this point the replay is
    // the observer's, posts nothing, and settles on its append like any other observer's replay.
    roleRow = { ...row, routeObserved: true };
    replayPosts = owesAReply(roleRow);
  }
  // Which bot answers, derived rather than stored: Chatwoot fans one message to up to two bot
  // routes (the conversation's assignee bot and the inbox's), so the route it came from is not who
  // should answer now; if the conversation moved to another bot, the ownership gate closes on that.
  // `agentBotChatwootId` is the repo's one answer, and it does not decrypt the token. Asked HERE,
  // above the mirror re-read: nothing may await between the fence answering "free" and the mark that
  // holds it, and the re-read is the one reading the body and the fence's graph key both come from.
  // The refusal it feeds stays below the body and above the fence, so a route with no persona
  // answers `unrecoverable` rather than `deferred`.
  const responderBotId =
    agentId === null
      ? null
      : await agentBotChatwootId(params.tenantId, instanceId, agentId, base);
  // NOTE: a null role is "nobody decided", not "the responder's": the row stranded between the claim
  // and the receiver's statement, or predates the column. Asked only where the answer can differ: a
  // route that IS the inbox's responder bot is the responder's whatever the column says (refusing
  // those would kill every ordinary strand). Any other route is an observer's or a drifted mirror,
  // and replaying it as the responder loses an observation or answers a message twice, so it is left
  // DEAD for an operator, as with the re-provisioned bot above.
  if (
    row.routeObserved === null &&
    observerRouteBotId === null &&
    routeBotId !== null &&
    routeBotId !== responderBotId
  ) {
    logger.warn(
      "chatwoot recovery: %s arrived on bot %d, which does not answer this inbox, and names no route role; it stranded before the receiver could state one and this module does not guess — not replayed",
      row.deliveryId,
      routeBotId,
    );
    return "unrecoverable";
  }
  // And bot equality is evidence only while the binding is OLDER than the delivery: one bot
  // serves every role its agent holds, so an observer re-bound as the responder keeps its Chatwoot
  // id, and the test above would read the responder's role off a binding that did not exist at
  // receipt, ending in a late reply. It refuses only where TWO facts agree: the stamp alone refuses
  // too much (any inbox bound while its traffic was in flight), and the generation (which moves on
  // EVERY binding write) alone would refuse the responder's own deliveries after any observe. A row
  // with no generation, as every older build's, keeps the stamp alone; the migration leaves it null.
  const bindingMovedSinceReceipt =
    row.bindingGeneration !== null && inbox?.bindingGeneration != null
      ? inbox.bindingGeneration !== row.bindingGeneration
      : true;
  if (
    row.routeObserved === null &&
    observerRouteBotId === null &&
    routeBotId !== null &&
    inbox?.responderBoundAt != null &&
    inbox.responderBoundAt > row.receivedAt &&
    bindingMovedSinceReceipt
  ) {
    logger.warn(
      "chatwoot recovery: %s arrived on bot %d and names no route role, and the responder binding it would be read against was made after the delivery — the role at receipt is not knowable from here; not replayed",
      row.deliveryId,
      routeBotId,
    );
    return "unrecoverable";
  }
  // And the ledger's own route, for a replay that only remembers. A transcription replay passes
  // the identity fence below because it posts nothing, but the id is also the left-hand side of the
  // ownership comparison: null, it goes LOOSE, a conversation another AgentBot holds reads as ours,
  // and the delivery path skips the ingestion this replay exists for. Replaying who the delivery
  // arrived as follows the rule used for the role: bindings move, and the question is about receipt
  // time. Only where the persona is gone and only for a replay that cannot answer; a reply-producing
  // one is refused below, since a bot id its persona no longer carries would post as nobody.
  const agentBotId =
    observerRouteBotId ?? responderBotId ?? (replayPosts ? null : routeBotId);

  // NOTE: the mirror learns the route, as a repair: `runAgentTurn` resolves the agent from the
  // EVENT's inbox, but `maybeConsumeCommandOrGate` resolves it from `Conversation.inboxId`, and on null
  // it runs NOTHING (not test mode, availability or contact authorization) while the turn still runs,
  // so a never-activated test agent would post to a real customer. Done here before the gates read
  // it, and again by the delivery path's own mirror write, whose stale branch fills a null route, so a
  // row a webhook creates after this write is covered too. Only from NULL: a column naming an inbox is
  // a statement this module cannot overrule. By the source's key, so a row a webhook created during
  // the REST reads is repaired here as well.
  if (inbox != null && (conv === null || conv.inbox === null)) {
    await runScopedOn(base, sysCtx(params.tenantId), (db) =>
      db.conversation.updateMany({
        where: {
          tenantId: params.tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
          inboxId: null,
        },
        data: { inboxId: inbox.id },
      }),
    );
  }

  // The pairing a never-mirrored conversation inherits, asked here, ABOVE the re-read, since
  // nothing may await between that read and the fence. Used only when the re-read still finds no
  // row: a webhook that mirrored it during the REST reads carries the real pairing.
  const contactToState =
    conv === null
      ? await contactToStateFor({
          tenantId: params.tenantId,
          instanceId,
          raw: liveRaw,
          base,
        })
      : undefined;
  const inherited =
    conv === null
      ? await pairingOfContact({
          tenantId: params.tenantId,
          instanceId,
          chatwootInboxId: routeInboxId,
          chatwootContactId: senderIdOf(liveRaw),
          base,
        })
      : null;
  // Re-read rather than carried from the load at the top: a webhook during the REST reads can
  // move `contactInboxId` (./mirror.ts writes it on an unversioned event), and the body and the
  // fence's graph key must come from the SAME reading, or the recovery fences one thread and runs on
  // another, and the old pairing in the body can be written back. Nothing between here and the fence
  // awaits, which is why the route's bot query sits above. The redirect pairing comes back too: the
  // mirror orders it by version, but `armRedirectChatFollowUp` UPSERTS a scheduler payload from the
  // event, so an old pairing would re-arm a follow-up for an episode the customer already left.
  const mirrorNow = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
    db.conversation.findUnique({
      // By the source's key, not the row loaded at the top: that row may not exist, and a webhook
      // during the REST reads may have created it.
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: params.tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: {
        contactInboxId: true,
        redirectOriginDisplayId: true,
        chatwootRedirectOriginAt: true,
        contactId: true,
        // NOTE: the conversation's own STATE, from HERE rather than `reconciled.state`: both are the
        // same row and neither is the live snapshot, and this is the later reading, so a handoff or
        // resolve landing while the route queries ran is in it. ONE reading is stated, not two.
        status: true,
        assigneeType: true,
        assigneeId: true,
        assigneeName: true,
        // The channel the age ceiling reads, off the row the hand-over will read.
        inbox: { select: { channelType: true } },
      },
    }),
  );
  // The pairing a late voice note's stored body carries, read only where the mirror has none: the
  // body is a webhook's own statement, kept until the row settles, so it is no inference. The
  // mirror's wins wherever it has one.
  const bodyPairing =
    (mirrorNow?.contactInboxId ?? null) === null && row.lateMediaUnread === true
      ? pairingInBody(row.payload)
      : null;
  const contactInboxId = mirrorNow
    ? (mirrorNow.contactInboxId ?? bodyPairing)
    : (bodyPairing ?? inherited);
  // A memory-only replay is owed to the shared memory, which only a pairing names, and it needs one
  // the mirror itself stored (or the row's own stored body): an inherited pairing is an inference,
  // and a webhook storing another one after this read would leave the words in the wrong memory. A row is no stand-in, since one
  // without a pairing is a row no webhook reached (often an earlier attempt's). Refused before the
  // claim, so it stays on the worklist with its attempts intact.
  if (!replayPosts && (mirrorNow?.contactInboxId ?? bodyPairing) == null) {
    logger.warn(
      "chatwoot recovery: %s owes memory on conversation %d, which has no pairing the mirror stored; left DEAD",
      row.deliveryId,
      conversationId,
    );
    return "unrecoverable";
  }
  // Asked only where the load found no row; stated wherever the re-read still has no contact, since a
  // conversation event that created the row meanwhile may have named none (see `contactToStateFor`).
  const sender =
    mirrorNow && mirrorNow.contactId !== null ? undefined : contactToState;

  const normalized = normalizeChatwootEvent(
    buildRecoveryPayload({
      event: row.event,
      conversation: {
        chatwootConversationId: conversationId,
        // NOTE: from the mirror, and only this one: the REST conversation renders no
        // `contact_inbox`. Re-read immediately above rather than taken from the load at the top,
        // because the pairing DOES move.
        contactInboxId,
        ...(sender !== undefined ? { sender } : {}),
        ...(mirrorNow ? {} : conversationFactsOf(liveRaw)),
        ...(!mirrorNow && live.updatedAt !== null
          ? { stateVersion: live.updatedAt }
          : {}),
        // Wherever the live identity is stated too: a row a webhook created meanwhile without a
        // contact still gets it, and its fields must be positioned at the reading they came from.
        ...((!mirrorNow || sender !== undefined) && live.lastActivityAt !== null
          ? {
              liveActivityAt: Math.floor(live.lastActivityAt.getTime() / 1000),
            }
          : {}),
        // Unstated without a row: only the mirror knows the pairing.
        redirectOriginDisplayId: mirrorNow
          ? mirrorNow.redirectOriginDisplayId
          : undefined,
        redirectOriginAt: mirrorNow?.chatwootRedirectOriginAt ?? null,
        // NOTE: a resolve that lands after this read is not ordered away here, by the delivery path's
        // rule: a brand-new incoming message is the one event allowed to move a stored `resolved`
        // back to `pending` (./state-order.ts), because in Chatwoot it really does reopen it. A live
        // delivery has the same exposure and a wider one (the payload is frozen at enqueue). The later
        // reading (`mirrorNow`) is stated; `state` is the fallback only for a vanished row, never per
        // FIELD, since a mirror `null` STATES that nobody holds the conversation and `??` would read
        // that statement as an absence.
        ...(mirrorNow
          ? {
              status: mirrorNow.status,
              assigneeType: mirrorNow.assigneeType,
              assigneeId: mirrorNow.assigneeId,
              assigneeName: mirrorNow.assigneeName,
            }
          : {
              status: state.status,
              assigneeType: state.assigneeType,
              assigneeId: state.assigneeId,
              assigneeName: state.assigneeName,
            }),
      },
      inboxId: routeInboxId,
      // The name is the mirror's copy of what the wire carried, and it is the one field here that
      // nothing observable turns on: its only consumer is the inbox upsert, which would write this
      // value back onto the very row it was read from. Carried because the rebuild reproduces the
      // body; null where the mirror has no row for the route, which is the placeholder case named
      // on the parameter.
      inboxName: inbox?.name ?? null,
      message: {
        id: messageId,
        content: typeof message.content === "string" ? message.content : null,
        messageType: message.message_type,
        private: message.private === true,
        createdAt:
          typeof message.created_at === "number" ? message.created_at : null,
        contentAttributes: isRecord(message.content_attributes)
          ? message.content_attributes
          : null,
        sender: isRecord(message.sender) ? message.sender : null,
        attachments: Array.isArray(message.attachments)
          ? message.attachments
          : [],
      },
    }),
  );
  // Unreachable in practice (the body above is built to normalize), and not an assertion: a
  // recovery that cannot produce an event has nothing to hand the delivery path, and saying so is
  // cheaper than a throw nobody catches.
  if (!normalized) return "unrecoverable";

  // THE AGE, ASKED AGAIN ON THE CUSTOMER'S OWN CLOCK. The check at the top is on `receivedAt`, which
  // is when THIS application inserted the ledger row, not when the customer wrote. A webhook
  // delayed by a Chatwoot retry or an outage on our side inserts late, so a message hours older than
  // the ceiling can pass that first check. The REST read is what finally supplies the true instant,
  // and it is asked BEFORE the claim so a refusal spends no attempt.
  const sentAt =
    typeof message.created_at === "number" ? message.created_at : null;
  // NOTE: a message with no clock is a degraded read, refused rather than replayed. The body's
  // `last_activity_at` comes from it, and without it the mirror falls back to the arrival of the
  // rebuilt event, moving `lastInboundAt` (the anchor of the follow-up episode gate and the WhatsApp
  // 24h window) forward by the time the row sat stranded. `unreachable`, like a body naming no inbox:
  // the fork renders `created_at` on every message the index serializes, so the read is degraded.
  if (sentAt === null) {
    logger.warn(
      "chatwoot recovery: %s came back without a created_at (conversation %d); the REST read is degraded",
      row.deliveryId,
      conversationId,
    );
    return "unreachable";
  }
  // NOTE: and only where a reply is coming. A transcription replay answers nobody, and its words
  // arrive on the write-back of an audio CREATED before them, so this cutoff would refuse exactly the
  // class it cannot help. Its bound is the row's own receipt, checked before any network against the
  // same ceiling. Asked of the EVENT alone and not of `replayPosts`, so an observer's replay of a
  // creation keeps the ceiling.
  if (
    row.event === TURN_BEARING_EVENT &&
    params.now.getTime() - sentAt * 1000 >
      recoveryAgeCeilingMs(
        roleRow,
        // Off the mirror as it stands now: a null inbox was repaired above to the route's, and a
        // webhook may have created the row during the REST reads. A conversation still not mirrored,
        // or an inbox that never learned its channel, takes the one the live conversation names.
        handOverChannel(mirrorNow?.inbox, canHandOverByRoute, liveRaw),
      )
  ) {
    return "unrecoverable";
  }

  // A late voice note's replay is decided by what the row recorded, never by the REST shape: an update
  // that arrived unread still owes its note when REST already carries the words a reading wrote back
  // (they are folded in, with no reading), and one that came with its words, or a row that cannot say,
  // rebuilt without them is a REST read that lost the transcription, not a note to read.
  const replaysUnreadNote = row.lateMediaUnread === true;
  // Still an inbound message, or the read was degraded: `inboundMessageId` is written for
  // nothing else, so a rebuild that comes out as anything else (a missing `message_type` normalizes
  // to "other") is a REST response that lost something, and handing it on would run no turn yet close
  // the loss. Either shape the ledger can name, asked as the classifier asks it: a creation must
  // rebuild as a new incoming message, a transcription strand must still carry its words or be the
  // unread note above. `unreachable`: the account answered with something unusable, which the next
  // attempt may not.
  const rebuiltInbound =
    isNewIncomingMessage(normalized) ||
    inboundTranscriptionOnUpdate(normalized) !== null ||
    replaysUnreadNote;
  // NOTE: An unread note is replayed only in the shape the delivery path reads as one (the audio
  // unread, or its words). Any other rebuild would be claimed and closed as an ordinary message,
  // its body dropped at the claim: refused before the claim, with the row untouched.
  if (
    replaysUnreadNote &&
    !hasPendingInboundMediaUpdate(normalized) &&
    inboundTranscriptionOnUpdate(normalized) === null
  ) {
    logger.warn(
      "chatwoot recovery: %s rebuilt without its voice note (as a %s message); the REST read is degraded, row left DEAD for the next attempt",
      row.deliveryId,
      normalized.message?.messageType ?? "unknown",
    );
    return "media_undecided";
  }
  // The replay reads that note, and a reading that decides nothing is held until the last attempt,
  // which folds in the unread-audio marker instead.
  const lateMediaUndecided = !replaysUnreadNote
    ? undefined
    : row.attempts + 1 >= MAX_RECOVERY_ATTEMPTS
      ? ("mark" as const)
      : ("hold" as const);
  let lateOutcome = null as LateMediaOutcome | null;
  if (!rebuiltInbound) {
    logger.warn(
      "chatwoot recovery: %s rebuilt as a %s message with nothing to replay, not the %s it was; the REST read is degraded",
      row.deliveryId,
      normalized.message?.messageType ?? "unknown",
      row.event,
    );
    return "unreachable";
  }

  // NOTE: a control command is not replayed: `/reset` deletes before the tail settles its row, so a
  // replay would delete the memory gathered SINCE; its author, an operator, can retype it, and the
  // row stays DEAD for them. Only where a command is ACTIVE, a TEST-mode agent (elsewhere `/reset` is
  // text the turn answers, ./webhook.ts), with the mode read here with the BINDING in one
  // transaction. Not on an OBSERVER's route, which never executes one and whose ingestion is what
  // stranded the row; only of a CREATION, as the live path asks. Why each, and the mode-flip window
  // left open: docs/chatwoot.md, "Webhook receiver", on the delivery recovery.
  if (
    isNewIncomingMessage(normalized) &&
    observerRouteBotId === null &&
    agentMode === "test" &&
    controlCommand(normalized) !== null
  ) {
    logger.info(
      "chatwoot recovery: %s carries a control command; not replayed (conversation %d)",
      row.deliveryId,
      conversationId,
    );
    return "unrecoverable";
  }

  // The fence is asked AGAIN just before the handoff (below): two REST reads and a reconcile
  // gave a live delivery, which does not consult the recovery claim, time to start a turn. BOTH keys,
  // the pair `/reset` asks in ./webhook.ts: the conversation key a turn takes at its top, and this
  // GRAPH key, which a follow-up NUDGE claims while posting (../../graph/nudge.ts). The graph half is
  // also asked of the ROW (`turnOwnsThread`, unreadable reads as "held"), since the Map says "free"
  // for a turn on another replica. It narrows the window without closing it; what covers the rest is
  // the mark held to the handoff, in this process, which under docs/deploy.md §4 is every one of
  // them. The rest of the argument: docs/chatwoot.md, "Webhook receiver", on the delivery recovery.
  const graphKey = resolveGraphThreadId(
    params.tenantId,
    instanceId,
    conversationId,
    contactInboxId,
  );
  // NOTE: a route whose agent has no bot identity is not recovered where the replay would post:
  // `heldByAnotherParty` compares ids, so with `ourAgentBotId` null the gate goes LOOSE and a
  // conversation another AgentBot holds reads as ours. The identity is what is missing, so this is not
  // narrowed to "held by another bot"; `unrecoverable`, the repair being an operator binding the inbox.
  // A transcription replay posts nothing and still runs, ownership asked with the ledger's route id;
  // where even that is missing, a loose comparison mis-answers only when an AGENT BOT holds the
  // conversation, so that case is refused. An agent bound to NOTHING still runs (its `no_agent` line).
  if (agentId !== null && agentBotId === null) {
    const heldByABot = (mirrorNow ?? state).assigneeType === "AgentBot";
    if (replayPosts || heldByABot) {
      logger.warn(
        "chatwoot recovery: %s routes to inbox %d, whose agent has no Chatwoot bot%s; not replayed",
        row.deliveryId,
        routeInboxId,
        heldByABot
          ? " and the conversation is held by an AgentBot this pass cannot name"
          : "",
      );
      return "unrecoverable";
    }
  }
  // The key a follow-up nudge reads before it fires, asked here and then HELD to the handoff.
  const handoffKey = chatwootThreadId(
    params.tenantId,
    instanceId,
    conversationId,
  );
  // Asked in three steps, because the middle one AWAITS and the other two cannot.
  //
  // The Map first, so a conversation already busy costs no query. Then the row, which is the only
  // reader that crosses replicas. Then the Map AGAIN, and that last ask is the one that decides:
  // `turnOwnsThread` reads a row, and a turn starting while that read is in flight marks the Map
  // and returns a row-read describing the instant before it did. Two Map lookups are what that
  // costs, and they are also the last thing before the mark, so nothing suspends between the answer
  // and the hold.
  if (isTurnInFlight(handoffKey) || isTurnInFlight(graphKey)) {
    return "deferred";
  }
  const durablyHeld =
    contactInboxId != null &&
    (await turnOwnsThread(
      {
        tenantId: params.tenantId,
        instanceId,
        contactInboxId,
        graphThreadId: graphKey,
      },
      base,
    ));
  if (durablyHeld || isTurnInFlight(handoffKey) || isTurnInFlight(graphKey)) {
    return "deferred";
  }
  // NOTE: A queued flush is a turn still coming for this conversation, and it reads the note's words
  // in with the message: a replay that folded them in first would leave them twice in memory, and one
  // whose route remembers nothing (a test responder) would spend its attempts on words the flush
  // writes. The ledger answers after the flush, so the replay waits, while this process drains them.
  if (
    row.event !== TURN_BEARING_EVENT &&
    (replaysUnreadNote || inboundTranscriptionOnUpdate(normalized) !== null) &&
    config.debounceWorker.enabled &&
    (await runScopedOn(base, sysCtx(params.tenantId), (db) =>
      db.schedulerJob.findFirst({
        where: {
          kind: "DEBOUNCE",
          dedupeKey: debounceDedupeKey(handoffKey),
          status: { in: ["PENDING", "CLAIMED"] },
        },
        select: { id: true },
      }),
    )) !== null
  ) {
    return "deferred";
  }

  // The row is put back if the delivery path throws, because the claim has already happened: a
  // scoped query that cannot reach the database escapes AFTER the CAS and leaves the row PROCESSING
  // with nothing holding it, so the next attempt answers `superseded` and the row waits thirty
  // minutes for the sweep, time it may not have against the age ceiling. Safe because this pass OWNS
  // the row (it won the CAS, and the write is guarded on the state it left), and `unreachable` rather
  // than a rethrow, so the scheduler's backoff runs and the retry finds a DEAD row to claim.
  let outcome: Awaited<ReturnType<typeof processChatwootDelivery>>;
  // A turn that threw is not an answer, and the delivery path's `"processed"` is about the ROW:
  // honest live, where the failure is recorded and announced, but for a recovery it would close the
  // loss on a customer nobody replied to. Asked for explicitly (`onDirectTurn`) rather than read back
  // off the world, since a recorded error or a missing outgoing message describes a MOMENT, not this
  // turn.
  let turnThrew = false;
  // The outcome the DIRECT turn reported, or null when no turn ran at all. Null is not a third kind
  // of failure: it is the gate having decided before any turn (a human holding the conversation, a
  // status that is not `pending`, a control command consumed), and the gate's decision IS the answer
  // to whether this message is still owed a reply.
  let turnOutcome: string | null = null;
  // Whether that turn's only send was refused with its reconciliation read failed.
  let turnUnconfirmed = false;
  // Whether the delivery path put the row back to DEAD itself. From then on it is the loss list's,
  // and a put-back here could undo a later turn's correction of it.
  let returned = false;
  // Whether that put-back was a late voice note left owed, whatever the reading said.
  let lateOwed = false;
  let lateProof = null as LateProof | null;
  // What the ingestion answered; null means it never ran. A memory-only replay reports no turn,
  // so `turnOutcome` stays null and passes every settlement test below, which is wrong for one that
  // also remembered nobody: an inbox unbound, switched off or flipped to test mode during the wait
  // reaches no ingestion branch, and the delivery still comes back `"processed"`.
  let ingestOutcome: string | null = null;
  // Held across the handoff and the turn, not merely probed, so the fence's answer stays true until
  // the replay recorded its outcome; released in the `finally`, since an unbalanced mark defers
  // every reader of the key until restart. BOTH keys:
  // the conversation key keeps `followUpHandler` and a second recovery off, and the GRAPH key keeps
  // `/reset` (`threadBusyForResetOn`) from clearing a memory this turn then restores. RESERVATIONS,
  // not invokes: counted as one, `markTurnOwning` would skip the attendance divider on a new
  // conversation. Process-local, left on docs/deploy.md §4's single-replica invariant; the window
  // and why the durable claim is not taken here: docs/chatwoot.md, "Mirror sync".
  const reservation = reserveTurn(handoffKey, graphKey);
  try {
    outcome = await processChatwootDelivery({
      tenantId: params.tenantId,
      instanceId,
      deliveryRowId: row.id,
      agentBotId,
      normalized,
      // NOTE: the role the delivery arrived with, so the replay does not re-derive it from bindings
      // that have moved since.
      routeObserved: observerRouteBotId !== null,
      routeAgentBotId: row.routeAgentBotId,
      // NOTE: the world the message arrived in, from the row rather than re-read: the replay resolves
      // the route against the binding as it stands now, and this lets that resolution say whether it
      // describes the same world.
      receiptBindingGeneration: row.bindingGeneration,
      // NOTE: what that pass owed. The row is the only witness that no turn was going to run on it,
      // and without this the re-execution decides from ownership as it stands now.
      owesMemoryOnly: row.owesMemoryOnly === true,
      // And its settlement scope, passed as the row holds it rather than coerced: `undefined` is
      // "the row does not say", which is a different instruction from `false`, and collapsing the
      // two would hand the widest scope to every row an older build wrote.
      settleScopedToThisDelivery: row.settleScopedToThisDelivery ?? undefined,
      // NOTE: the claim does not revoke the original handler: `DEAD` is the sweep's verdict, and a
      // stalled handler holds no lock this side can take, so claiming from `DEAD` takes back the
      // LEDGER only (its own tx2 CAS then settles nothing). Two INVOKES are fenced: a handler in
      // `runAgentTurn` holds the thread's durable claim, which the fence above asks. What is left is
      // a handler stalled half an hour BEFORE its turn (every await there has its own deadline, so
      // the process is pathological), overlapping as two live deliveries can.
      claimFrom: "DEAD",
      onReplayReturned: () => {
        returned = true;
      },
      onLateNoteOwed: () => {
        lateOwed = true;
      },
      onLateProof: (p) => {
        lateProof = p;
      },
      // NOTE: handed to the direct turn, whose end-of-turn rewrites of the channel do not count it
      // as another invoke; every other reader still does.
      reservation,
      onIngest: (o) => {
        ingestOutcome = o;
      },
      ...(row.lateMediaUnread === true ? { arrivedUnread: true } : {}),
      // NOTE: The recorded debt lets the replay skip the election only on the binding that decided it:
      // a rebind may have handed the route to an agent that is not that reader.
      ...(row.lateMediaOwed === true && !bindingMovedSinceReceipt
        ? { lateMediaOwed: true }
        : {}),
      ...(lateMediaUndecided === undefined
        ? {}
        : {
            lateMediaUndecided,
            onLateMediaReading: (o: LateMediaOutcome) => {
              lateOutcome = o;
            },
          }),
      onDirectTurn: (r) => {
        // NOTE: A turn can throw after a send it could not confirm (a transfer's closing line on the
        // failure path), and then a retry would answer twice if that send landed.
        turnUnconfirmed = r.answer === "unconfirmed";
        if (r.kind === "error") turnThrew = true;
        // NOTE: recorded, not judged. `TURN_SETTLED` below is what decides, and it is a POSITIVE list
        // for a reason this hook cannot enforce on its own: an outcome nobody has considered yet
        // must not close a loss by defaulting into the good half.
        else turnOutcome = r.outcome;
      },
      base,
      deps: params.deps,
    });
  } catch (e) {
    // The turn already reported a send it could not confirm, and something after it threw. A retry
    // would answer twice if that send landed, so the row goes back to DEAD from wherever the tail
    // left it (PROCESSING, or PROCESSED when only a later write failed) and the job ends.
    if (turnUnconfirmed) {
      if (returned) return "unconfirmed";
      const put = await markAndPutBack(
        params.tenantId,
        row,
        conv?.id,
        base,
        params.deps?.sleep,
      );
      logger.error(
        "chatwoot recovery: the delivery path threw on %s (conversation %d) after a send it could not confirm; not retried, row put back to DEAD: %s. %s",
        row.deliveryId,
        conversationId,
        put,
        e instanceof Error ? e.message : String(e),
      );
      return "unconfirmed";
    }
    // The mirror read before the replay may predate it: a replay that created the mirror is
    // the one whose refusal is held under its id, so a missing one is read again.
    const convDbId = !replaysUnreadNote
      ? null
      : (conv?.id ??
        (await mirrorRowIdOf(
          base,
          params.tenantId,
          instanceId,
          conversationId,
        ).catch(() => null)));
    // The row is on PROCESSING here, which the sweep revisits, so a write that cannot land is
    // recoverable without anyone: the row is declared stranded again thirty minutes later.
    const put = await putRowBack({
      base,
      tenantId: params.tenantId,
      rowId: row.id,
      from: "PROCESSING",
      sleep: params.deps?.sleep,
      heldRefusal:
        convDbId !== null &&
        heldMediaRefusalCovers(params.tenantId, convDbId, messageId)
          ? { conversationDbId: convDbId, messageId }
          : null,
    });
    logger.error(
      "chatwoot recovery: the delivery path threw on %s (conversation %d); row put back to DEAD: %s — %s",
      row.deliveryId,
      conversationId,
      put === "restored"
        ? "yes"
        : put === "moved"
          ? "no, it had moved"
          : "NO, the write failed; the sweep will report it stranded again",
      e instanceof Error ? e.message : String(e),
    );
    // The account was read before the claim, so this is never `unreachable`. The error reaches the
    // job with its cause: a database with no connection is rescheduled there, anything else fails
    // the job with a message naming what failed, and the scheduler backs off.
    throw new Error(
      `recovery: the delivery path failed: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  } finally {
    // Both, in the same place, for the reason the mark states: an unbalanced one makes every reader
    // of that key defer on this conversation until the process restarts, and for the graph key that
    // reader is the reset command, which would refuse for good.
    reservation.release();
  }
  // "skipped" means the claim matched nothing: another recovery took the row between the read above
  // and the CAS, and the winner is running it, or a turn whose send could not be confirmed decided the
  // row while this one read Chatwoot. Or the replay ran and its close was refused: the sweep took the
  // row back and another turn's doubtful send marked it, so it stays on the loss list. Either way
  // this pass has nothing left to do and nothing to retry. Read off the row, never inferred from the
  // skip: a dispatch that resolved no route (a degraded rebuild on an observer's route) claimed
  // nothing, and the row, still DEAD, is this recovery's to retry.
  if (outcome !== "processed") {
    const now = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
      db.chatwootWebhookDelivery.findUnique({
        where: { id: row.id },
        select: { status: true, sendUnconfirmedAt: true },
      }),
    );
    // NOTE: A doubtful send's mark keeps a row out of a replay's claim on purpose: superseded. A DEAD
    // row another pass already put back is retried too: the job is one per row, and the next pass
    // reads it again from the start. A late note's retry is told as the note, since the account was read.
    if (now?.status !== "DEAD" || now.sendUnconfirmedAt !== null)
      return "superseded";
    return replaysUnreadNote ? "media_undecided" : "unreachable";
  }

  // The turn ran and left this message UNSETTLED unless its outcome is in `TURN_SETTLED`, a
  // POSITIVE list because the honest default for an outcome nobody considered is "still owed".
  // `superseded` does not settle: live, the newer message's delivery carries the reply, but here it
  // can have finished before this turn ingested the stranded text. `empty` does not: the row exists
  // because the customer was left waiting. `no-agent` / `agent-unavailable` write their own
  // operator-facing line and must not take the message off that operator's worklist.
  // A send that may have landed settles nothing either: nothing was confirmed, and replaying would
  // answer twice if it did land, so the row goes back to the loss list without a retry.
  const turnUnsettled =
    turnOutcome !== null && (!TURN_SETTLED.has(turnOutcome) || turnUnconfirmed);
  // And the memory-only replay is unsettled when nothing looked at the message: a route with
  // continuous ingestion must have decided (`queued` remembered it, `nothing` is the gate needing
  // nothing, `no-thread` has nowhere to hold it, `covered` is the responder already having it).
  // Silence is no route having asked, so the row goes back to DEAD for an inbox bound and switched
  // on again. Only for the replay that posts nothing; where a turn was owed, `TURN_SETTLED` answers.
  // A route that remembers nothing between turns (a test responder) asks no ledger: a turn that
  // covered the message is still the proof the memory has it, read here for that route.
  const noRouteAsked =
    !replayPosts && ingestOutcome === null && lateProof === null;
  if (
    noRouteAsked &&
    !replaysUnreadNote &&
    (await runScopedOn(base, sysCtx(params.tenantId), (db) =>
      db.chatwootWebhookDelivery.findFirst({
        where: {
          chatwootInstanceId: instanceId,
          conversationId,
          inboundMessageId: messageId,
          turnCovered: true,
        },
        select: { id: true },
      }),
    )) !== null
  ) {
    logger.info(
      "chatwoot recovery: %s (conversation %d) closed, a turn already covered the message",
      row.deliveryId,
      conversationId,
    );
    return "covered";
  }
  const memoryUnsettled =
    // NOTE: A late voice note's proof is the delivery path's own answer, ingestion or not.
    noRouteAsked ||
    // A reply replay the gate turned into memory (a person holds the conversation) still owes the
    // words to the shared memory, which `no-thread` says no pairing names. Every webhook carries the
    // pairing, so a row without one is a row no webhook reached, often the one an earlier attempt
    // created: whether the row exists says nothing, and the delivery goes back to DEAD.
    (replayPosts && turnOutcome === null && ingestOutcome === "no-thread");
  // The delivery path already put the row back to DEAD for a late voice note it found no proof to
  // close on (an undecided reading, or a route that could not remember the note): the attempt stays
  // spent and the next one replays it, until the last leaves the row on the loss list.
  if (
    lateOwed ||
    (lateProof === null &&
      lateOutcome === "undecided" &&
      (lateMediaUndecided === "hold" || returned))
  ) {
    logger.warn(
      lateMediaUndecided === "hold"
        ? "chatwoot recovery: %s (conversation %d) could not remember the voice note the update brought; row %s, the next attempt replays it"
        : "chatwoot recovery: %s (conversation %d) could not remember the voice note on its last attempt; row %s",
      row.deliveryId,
      conversationId,
      returned
        ? "back on DEAD"
        : "NOT put back, the sweep will report it stranded again",
    );
    return "media_undecided";
  }
  if (turnThrew || turnUnsettled || memoryUnsettled) {
    if (turnUnconfirmed) {
      if (!returned) {
        const put = await markAndPutBack(
          params.tenantId,
          row,
          conv?.id,
          base,
          params.deps?.sleep,
        );
        logger.warn(
          "chatwoot recovery: the send on %s (conversation %d) could not be confirmed, so the loss is NOT closed; row marked and put back to DEAD: %s",
          row.deliveryId,
          conversationId,
          put,
        );
      }
      return "unconfirmed";
    }
    // The row goes BACK to DEAD, the same repair as for a throw: it left the worklist at the
    // claim and the customer is still owed. The attempt stays spent, so `MAX_RECOVERY_ATTEMPTS`
    // bounds the retrying. From PROCESSED, the state nothing revisits (the sweep reads PENDING and
    // PROCESSING), so a write that cannot land is said at `error`, naming the row. No closing line,
    // because nothing closed.
    const put = await putRowBack({
      base,
      tenantId: params.tenantId,
      rowId: row.id,
      from: "PROCESSED",
      sleep: params.deps?.sleep,
    });
    if (put === "failed") {
      logger.error(
        "chatwoot recovery: %s (conversation %d) is left PROCESSED with nobody answered — nothing revisits that state, so it needs an operator",
        row.deliveryId,
        conversationId,
      );
      await announceUnanswered(params.tenantId, row.id, base, {
        leftProcessed: true,
        makeClient: params.deps?.makeClient,
      });
    }
    logger.warn(
      "chatwoot recovery: the turn %s on %s (conversation %d), so the loss is NOT closed; row put back to DEAD: %s",
      turnThrew
        ? "threw"
        : memoryUnsettled
          ? ingestOutcome === "no-thread"
            ? "never ran and the message has no stored pairing to be remembered under"
            : "never ran and no route ingested the message either"
          : `came back "${turnOutcome}"`,
      row.deliveryId,
      conversationId,
      put === "restored"
        ? "yes"
        : put === "moved"
          ? "no, it had moved"
          : "NO, the write failed",
    );
    // NOTE: two roads, because they wait on different things. A THROW (a model or provider that
    // could not answer) and the memory-only case (an inbox unbound or switched off) are conditions
    // an operator repairs, so they back off toward the dead-letter line. Every SETTLED non-answer is
    // nothing a retry improves, so the job completes and the row stays DEAD on the operator's page.
    return turnThrew || memoryUnsettled ? "unreachable" : "superseded";
  }

  // A note closed with nothing to append is no recovery: a turn already had it (`covered`), or there
  // was nothing to remember, a decision without words, or a route that remembers nothing by design
  // (`decided`). No closing line, so the rate counts only what a recovery put back.
  if (
    lateProof === "turn" ||
    lateProof === "decided" ||
    lateProof === "no-words" ||
    lateProof === "not-owed"
  ) {
    logger.info(
      "chatwoot recovery: %s (conversation %d) closed with nothing to append (%s)",
      row.deliveryId,
      conversationId,
      lateProof,
    );
    return lateProof === "turn" ? "covered" : "decided";
  }
  const lateMarked = lateProof === "marker";
  // The line that closes the loss, written HERE: `retireCoveredDeliveries` corrects only rows
  // it moves out of `DEAD` itself, and this row left `DEAD` at the claim, so without this it leaves
  // the worklist with the operator's page about it still open. "recovered" rather than "answered" or
  // "consumed", because with coalescing on the reply is the flush's, minutes from now. `warn`, like
  // the correction it stands in for, so it lands on the Logs page (a channel's `minLevel` defaults
  // to `error`) rather than paging.
  // A conversation that had no row at the top has one now: the delivery path mirrored it.
  const conversationRowId =
    conv?.id ??
    (
      await runScopedOn(base, sysCtx(params.tenantId), (db) =>
        db.conversation.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootConversationId: {
              tenantId: params.tenantId,
              chatwootInstanceId: instanceId,
              chatwootConversationId: conversationId,
            },
          },
          select: { id: true },
        }),
      )
    )?.id ??
    null;
  const closed = await writeFlowEvent(
    {
      tenantId: params.tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: conversationRowId,
      agentId,
      base,
    },
    {
      stage: "delivery",
      level: "warn",
      status: lateMarked ? "error" : "ok",
      detail: {
        // A note whose words never came closes on its marker: a loss, kept out of the recovery rate.
        outcome: lateMarked ? "media_unread" : "recovered",
        deliveryEvent: row.event,
        // The three the sweep's own loss line carries, so the two can be read as one story, plus
        // the delivery id its log line named.
        deliveryId: row.deliveryId,
        messageId,
        conversationId,
      },
    },
  );
  // `writeFlowEvent` swallows its own failure and reports it, the same shape the sweep's own lines
  // use. Loud, because nothing retries this one: the row has already left DEAD, so the loss is out
  // of the worklist with the page an operator received still open, and this log line is the only
  // remaining trace of how it ended.
  if (!closed.delivered) {
    logger.error(
      "chatwoot recovery: %s was recovered but its closing line could not be written; the loss reported for conversation %d has nothing closing it",
      row.deliveryId,
      conversationId,
    );
  }
  return lateMarked ? "media_unread" : "recovered";
}

// The contact's pairing a stored webhook body names, or null for a body that is gone, no longer
// decrypts, or names none.
function pairingInBody(payload: string | null): number | null {
  if (payload === null) return null;
  try {
    // NOTE: Read by the live normalizer, so every shape the receiver accepted is read the same way.
    return (
      normalizeChatwootEvent(JSON.parse(decryptJson<string>(payload)))
        ?.contactInboxId ?? null
    );
  } catch {
    return null;
  }
}

// The conversation mirror's row id, read now.
async function mirrorRowIdOf(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
): Promise<bigint | null> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: { id: true },
    }),
  );
  return row?.id ?? null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// The raw page item for one message id. Raw on purpose: `parseChatwootMessages` returns the shape
// the RENDERER wants (transcriptions, attachment types, reply ids) and drops the sender object and
// the attachment records, which is precisely what a body has to carry.
function findRawMessage(
  raw: unknown,
  id: number,
): Record<string, unknown> | null {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.payload)
      ? raw.payload
      : [];
  for (const item of list) {
    if (isRecord(item) && item.id === id) return item;
  }
  return null;
}

// ── The job ──────────────────────────────────────────────────────────────────────────────────────
//
// A kind of its own rather than work the sweep does inline, and lanes.ts states the reason as a
// rule: the sweep spends no provider capacity and this spends a whole turn. Folded into the sweep,
// one pass over a backlog would start a batch's worth of agent turns inside a job whose lane is
// sized for indexed queries.

export function deliveryRecoveryDedupeKey(deliveryRowId: bigint): string {
  return `delivery-recovery:${deliveryRowId}`;
}

// Whether a stranded row is worth arming a recovery FOR, asked of the row alone: one naming no
// conversation or no message was written by an older build and has nothing to rebuild a body from.
// ONE definition with two callers: the recovery re-asks it after claiming (the row is readable only
// then), and the sweep asks it before arming, because a job that can only say "unrecoverable" still
// takes a claim, and on an upgrade's backfill those would be the OLDEST rows, pushing the recoveries
// that can work behind them. A type predicate, so the caller that USES the two ids gets them
// narrowed by the statement that decided they are there, not by a second null check.
export function isRecoverableStrand<
  T extends { conversationId: number | null; inboundMessageId: number | null },
>(row: T): row is T & { conversationId: number; inboundMessageId: number } {
  return row.conversationId !== null && row.inboundMessageId !== null;
}

// The contact's pairing on this inbox, for a conversation the mirror never learned: the REST
// conversation renders no `contact_inbox`, and the memory a contact's conversations share is keyed
// on it. Read off the contact's other mirrored conversations on the same inbox, and only when they
// name exactly one: none is a first contact, with no shared memory to reach, and two is a contact
// Chatwoot paired twice, where choosing would put this reply in the wrong history. Null in both,
// which keys the turn on the conversation.
async function pairingOfContact(p: {
  tenantId: bigint;
  instanceId: bigint;
  chatwootInboxId: number;
  chatwootContactId: number | null;
  base: PrismaClient;
}): Promise<number | null> {
  const contactId = p.chatwootContactId;
  if (contactId === null) return null;
  const rows = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.conversation.findMany({
      where: {
        tenantId: p.tenantId,
        chatwootInstanceId: p.instanceId,
        contactInboxId: { not: null },
        inbox: { chatwootInboxId: p.chatwootInboxId },
        contact: { chatwootContactId: contactId },
      },
      distinct: ["contactInboxId"],
      select: { contactInboxId: true },
      take: 2,
    }),
  );
  return rows.length === 1 ? (rows[0]?.contactInboxId ?? null) : null;
}

// The contact a never-mirrored conversation states, so the row the delivery path creates is linked to
// it and the contact gate has an identity to ask about. A contact the mirror already has is linked by
// id alone: its identity fields read now, at the stranded message's clock, could empty what a newer
// event stored, and an absent key leaves the stored value alone. A contact the mirror never saw has
// nothing to empty, so Chatwoot's whole reading is stated.
async function contactToStateFor(p: {
  tenantId: bigint;
  instanceId: bigint;
  raw: unknown;
  base: PrismaClient;
}): Promise<Record<string, unknown> | undefined> {
  const id = senderIdOf(p.raw);
  if (id === null || !isRecord(p.raw) || !isRecord(p.raw.meta))
    return undefined;
  const live = p.raw.meta.sender;
  if (!isRecord(live)) return undefined;
  const known = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.contact.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootContactId: {
          tenantId: p.tenantId,
          chatwootInstanceId: p.instanceId,
          chatwootContactId: id,
        },
      },
      select: { id: true },
    }),
  );
  return known ? { id } : live;
}

// The facts a REST conversation states that the delivery path mirrors, for the body of one the mirror
// never learned. The keys the normalizer reads off a conversation and this body does not set itself.
const LIVE_FACT_KEYS = [
  "custom_attributes",
  "labels",
  "kanban_task",
  "group_type",
  "channel",
  "created_at",
  "first_reply_created_at",
] as const;

function conversationFactsOf(raw: unknown): {
  liveFacts?: Record<string, unknown>;
} {
  if (!isRecord(raw)) return {};
  const facts: Record<string, unknown> = {};
  for (const key of LIVE_FACT_KEYS) {
    if (key in raw) facts[key] = raw[key];
  }
  // The REST view renders the channel under `meta`, where the webhook's body has it at the top.
  if (!("channel" in facts) && isRecord(raw.meta) && "channel" in raw.meta) {
    facts.channel = raw.meta.channel;
  }
  return { liveFacts: facts };
}

// The contact a REST conversation names, `meta.sender.id`.
function senderIdOf(raw: unknown): number | null {
  if (!isRecord(raw) || !isRecord(raw.meta)) return null;
  const sender = raw.meta.sender;
  return isRecord(sender) && typeof sender.id === "number" ? sender.id : null;
}

// Arms the recovery of ONE stranded row. Called by the sweep at the moment it declares the row DEAD,
// which is the only moment anything knows the row just became recoverable: the sweep's own query
// reads PENDING and PROCESSING, so a DEAD row is invisible to every later pass.
//
// `rearm: "new-work"` because that is what a second arming would be. A row can only be declared DEAD
// once (`finish` is a CAS), so in practice this is armed once per row and the question is
// hypothetical; answered anyway, because the row it upserts carries the failure budget, and a row
// re-armed as the same work would hand a recovery that keeps failing a fresh five every time.
export async function armDeliveryRecovery(
  tenantId: bigint,
  deliveryRowId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await enqueueJob({ ...deliveryRecoveryJob(tenantId, deliveryRowId), base });
}

// The same arming inside a caller's transaction, for one that must commit the row's DEAD and its
// recovery together: a DEAD row with no job is invisible to the sweep and to every later pass.
export async function armDeliveryRecoveryOn(
  db: ScopedDb,
  tenantId: bigint,
  deliveryRowId: bigint,
): Promise<void> {
  await upsertJobRow(db, deliveryRecoveryJob(tenantId, deliveryRowId));
}

function deliveryRecoveryJob(
  tenantId: bigint,
  deliveryRowId: bigint,
): JobRowParams {
  return {
    tenantId,
    kind: "DELIVERY_RECOVERY",
    dedupeKey: deliveryRecoveryDedupeKey(deliveryRowId),
    // Now. The message has already waited out the staleness window; what it is waiting on next is
    // the shared tick, which is the delay this design accepts (lanes.ts).
    runAt: new Date(),
    // A bigint does not survive JSON, and the payload column is one. Read back with parseDbId.
    payload: { deliveryRowId: String(deliveryRowId) },
    rearm: "new-work",
  };
}

function readDeliveryRowId(payload: unknown): bigint | null {
  if (!isRecord(payload)) return null;
  const v = payload.deliveryRowId;
  // NOTE: `parseDbId` and not a local digits check, because the tree has ONE answer to "is this an
  // id?" and a scheduler payload is a transport like any other. The digits check is what matters
  // here, and it has a test: `BigInt` reads "0x10" as sixteen, which recovers a DIFFERENT row. An id
  // past 2^63-1 reaches the CAS and matches nothing, like any wrong in-range id.
  return typeof v === "string" ? parseDbId(v) : null;
}

function deliveryRecoveryHandler(
  job: ClaimedJob,
  base: PrismaClient,
): Promise<JobResult> {
  return runRecoveryJob(job, base);
}

// The handler's body, with `deps` for a test that drives a claimed job minus the network.
export async function runRecoveryJob(
  job: ClaimedJob,
  base: PrismaClient,
  deps?: RuntimeDeps,
): Promise<JobResult> {
  const deliveryRowId = readDeliveryRowId(job.payload);
  // Nothing to work on, and no attempt can produce one. Failing would spend five attempts and then
  // announce a lost message that this job never identified in the first place.
  if (deliveryRowId === null) {
    logger.error(
      "chatwoot recovery: job %s carries no delivery row id; nothing to recover",
      String(job.id),
    );
    return { outcome: "done" };
  }

  let outcome: RecoveryOutcome;
  try {
    outcome = await recoverStrandedDelivery({
      tenantId: job.tenantId,
      deliveryRowId,
      base,
      ...(deps ? { deps } : {}),
    });
  } catch (err) {
    // A database that could not serve the recovery's own reads says nothing about the delivery or
    // the account: it is retried later, without spending the attempts the dead-letter line counts.
    // Any other error fails the job with its own message. Either way, a claim the scheduler already
    // gave up on is this attempt's last word, so the unanswered line is written first.
    if (await schedulerGaveUp(job, base)) {
      await announceUnanswered(job.tenantId, deliveryRowId, base, {
        makeClient: deps?.makeClient,
      });
    }
    if (!isDatabaseUnavailable(err)) throw err;
    logger.warn(
      "chatwoot recovery: the database had no free connection for delivery row %s; retrying later",
      String(deliveryRowId),
    );
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + BUSY_RETRY_MS),
    };
  }
  // NOTE: Every outcome that ends the job without retrying it is where the loss is decided: a row
  // still DEAD now stays DEAD, and the sweep's line about it was `info` because this job was coming.
  // A retrying outcome decides it too when the scheduler already gave up on this claim: a last
  // attempt past its deadline is dead-lettered while the row is still PROCESSING, so the dead-letter
  // hook found nothing to announce, and nothing runs after this.
  // NOTE: an unconfirmed send ends the job: the recovery marked the row (its line asks the operator to
  // check the conversation), or said at `error` that it could not, and nothing hands it over for a
  // second answer.
  if (outcome === "unconfirmed") return { outcome: "done" };
  if (
    (outcome !== "deferred" &&
      outcome !== "unreachable" &&
      outcome !== "media_undecided") ||
    (await schedulerGaveUp(job, base))
  ) {
    await announceUnanswered(job.tenantId, deliveryRowId, base, {
      makeClient: deps?.makeClient,
    });
  }
  // NOTE: the two retrying outcomes take DIFFERENT roads. BUSY reschedules, which CLEARS the failure
  // budget: a turn is deliberately unbounded (the sweep waits thirty minutes) while this kind's
  // backoffs are spent in eighteen (`JOB_RETRY_BASE_MS`), so as `fail` a conversation's second
  // stranded message would burn its ladder behind the first's legitimate turn; `MAX_RECOVERY_AGE_MS`
  // bounds the rescheduling. UNREACHABLE fails, spending the budget, because an account that stays
  // unreadable has to be given up on and SAID at the dead-letter line.
  if (outcome === "deferred") {
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + BUSY_RETRY_MS),
    };
  }
  if (outcome === "unreachable") {
    return {
      outcome: "fail",
      error: "recovery: the Chatwoot account could not be read",
    };
  }
  if (outcome === "media_undecided") {
    return {
      outcome: "fail",
      error:
        "recovery: the voice note is still owed (it could not be read, or no route of this delivery could remember it)",
    };
  }
  return { outcome: "done" };
}

// The line that alerts on a stranded message nobody answered, written when its recovery ends with
// the row still DEAD, when the recovery job dies with it still DEAD, or when the recovery left it on
// PROCESSED with nobody answered because putting it back failed (`leftProcessed`), the state nothing
// revisits. Once per delivery: a re-run of the same job finds the line and writes nothing.
// Best-effort, like every line here: the row stays where it is either way.
// Whether the scheduler already dead-lettered this very claim, read rather than assumed: false on
// any doubt, which leaves the announcement to the hook or the next attempt.
async function schedulerGaveUp(
  job: ClaimedJob,
  base: PrismaClient,
): Promise<boolean> {
  const row = await runScopedOn(base, sysCtx(job.tenantId), (db) =>
    db.schedulerJob.findUnique({
      where: { id: job.id },
      select: { status: true, claimSeq: true },
    }),
  ).catch(() => null);
  return row?.status === "DEAD" && row.claimSeq === job.claimSeq;
}

// The channel the live conversation names (`meta.channel`), for a mirrored inbox that never learned
// its own.
function liveChannelOf(raw: unknown): string | null {
  const meta = isRecord(raw) && isRecord(raw.meta) ? raw.meta : null;
  return typeof meta?.channel === "string" ? meta.channel : null;
}

// The channel the age ceiling reads: the mirror's inbox, or the live conversation's where that inbox
// never learned it. With no inbox at all, the live channel only where a refusal can still be handed
// over: the hand-over's persona is then the delivery's responder route, and a row whose route names
// no current persona (`routeHasPersona`) keeps `MAX_RECOVERY_AGE_MS`.
function handOverChannel(
  inbox: { channelType: string | null } | null | undefined,
  canHandOverByRoute: boolean,
  raw: unknown,
): string | null {
  if (inbox) return inbox.channelType ?? liveChannelOf(raw);
  return canHandOverByRoute ? liveChannelOf(raw) : null;
}

// Whether the delivery's responder route still names a persona the hand-over can post as: the route
// a row recorded can belong to a bot re-provisioned since, which `announceFailedTurn` would not find.
async function routeHasPersona(
  tenantId: bigint,
  instanceId: bigint,
  row: Parameters<typeof respondingRouteBot>[0],
  base: PrismaClient,
): Promise<boolean> {
  const routeBotId = respondingRouteBot(row);
  if (routeBotId === null) return false;
  const bot = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootAgentBot.findFirst({
      where: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootAgentBotId: routeBotId,
      },
      select: { accessToken: true },
    }),
  );
  return Boolean(bot?.accessToken);
}

// The bot a delivery arrived on, when the receiver recorded it as the RESPONDER's route; null for an
// observer's, for a role nobody stated, and for a row an older build wrote.
function respondingRouteBot(row: {
  routeAgentBotId: number | null;
  routeObserved: boolean | null;
}): number | null {
  return row.routeObserved === false ? row.routeAgentBotId : null;
}

// Whether a delivery that stated no role came in on an OBSERVER's route, from what survives: the bot
// it arrived on belongs to an agent whose observer row on this inbox is OLDER than the delivery, and
// the conversation is not held by that bot (a held conversation takes the responder's path live). One
// agent cannot both answer and watch an inbox, so that route was an observer's. The rule the
// human-reply recovery follows (./recover-human-reply.ts).
async function observedByEvidence(params: {
  tenantId: bigint;
  instanceId: bigint;
  routeBotId: number;
  inboxDbId: bigint;
  receivedAt: Date;
  // Every reading of who holds the conversation (the mirror, the live snapshot): any one saying the
  // route's bot holds it is enough to refuse the observer's role.
  holders: Array<
    | { assigneeType: string | null; assigneeId: number | null }
    | null
    | undefined
  >;
  base: PrismaClient;
}): Promise<boolean> {
  if (
    params.holders.some(
      (h) =>
        h?.assigneeType === "AgentBot" &&
        h.assigneeId !== null &&
        h.assigneeId === params.routeBotId,
    )
  )
    return false;
  return runScopedOn(params.base, sysCtx(params.tenantId), async (db) => {
    const bot = await db.chatwootAgentBot.findFirst({
      where: {
        tenantId: params.tenantId,
        chatwootInstanceId: params.instanceId,
        chatwootAgentBotId: params.routeBotId,
      },
      select: { agentId: true },
    });
    if (bot === null) return false;
    return (
      (await db.inboxObserver.count({
        where: {
          tenantId: params.tenantId,
          inboxId: params.inboxDbId,
          agentId: bot.agentId,
          createdAt: { lte: params.receivedAt },
        },
      })) > 0
    );
  });
}

// Whether the delivery owed the customer a reply, or only the agent's memory: an observer's route, a
// transcription write-back (`message_updated`) and a row marked `owesMemoryOnly` replay into memory and
// post nothing.
function owesAReply(row: {
  routeObserved: boolean | null;
  event: string;
  owesMemoryOnly: boolean | null;
}): boolean {
  return (
    row.routeObserved !== true &&
    row.event === TURN_BEARING_EVENT &&
    row.owesMemoryOnly !== true
  );
}

// Who we are on this conversation, for the reply boundary: our bot's Chatwoot id and the inbox's
// WhatsApp provider, read off the mirror. The bot is null when the mirror cannot say (no agent bound,
// as on a monitoring-only inbox), and then no bot reply is taken as somebody else's: ours, whose reply
// answers only what its turn took, is indistinguishable. The provider stands on its own.
async function replyIdentity(params: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
}): Promise<ReplyIdentity> {
  const bound = await runScopedOn(params.base, sysCtx(params.tenantId), (db) =>
    db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: params.tenantId,
          chatwootInstanceId: params.instanceId,
          chatwootConversationId: params.conversationId,
        },
      },
      select: { inbox: { select: { agentId: true, provider: true } } },
    }),
  );
  const agentId = bound?.inbox?.agentId;
  const managedBotId = agentId
    ? await agentBotChatwootId(
        params.tenantId,
        params.instanceId,
        agentId,
        params.base,
      )
    : null;
  return { managedBotId, whatsappProvider: bound?.inbox?.provider ?? null };
}

// How far past the stranded message the catch-up read walks before leaving the decision to the line.
const SUPERSEDED_MAX_PAGES = 10;

// Whether the conversation itself has moved past the stranded message, read live, because the row
// cannot say: a later turn retires only the rows it ran over, and one still PENDING then, or one a
// person answered, stays DEAD. Two answers close it: a reply past the delivery path's own boundary
// (Chatwoot's sender-less outgoing, an away message, an automation, a survey, answers nothing), or
// the conversation resolved. Null on anything the read cannot settle, which leaves the line as it
// was: a page about an answered customer is noise, and silence about a waiting one is the loss.
async function supersededLive(params: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  messageId: number;
  routeBotId: number | null;
  base: PrismaClient;
  makeClient?: RuntimeDeps["makeClient"];
}): Promise<"answered" | "resolved" | null> {
  try {
    const client = await loadChatwootClient(
      params.tenantId,
      params.instanceId,
      {
        base: params.base,
        ...(params.makeClient ? { makeClient: params.makeClient } : {}),
      },
    );
    const conv = await client.getConversation(params.conversationId);
    if (isRecord(conv) && conv.status === "resolved") return "resolved";
    // The catch-up read lists by id and stops at a page, so a reply behind a hundred notes or
    // customer messages is on a later one: walked until a reply or a short page, and bounded, since
    // a conversation that far ahead without one is left to the line as it was.
    const identity = await replyIdentity(params);
    let cursor = params.messageId;
    for (let read = 0; read < SUPERSEDED_MAX_PAGES; read++) {
      const rows = parseChatwootMessages(
        await client.getMessages(params.conversationId, { after: cursor }),
      );
      // The delivery path's own boundary: a person, another bot or the paired phone answers every
      // message before its reply. Our bot's reply is not evidence here (a turn answers what it took,
      // which a later reply cannot tell apart from an orphan it left out); the rows a turn ran over
      // are retired by the turn itself (`retireCoveredDeliveries`).
      // The delivery's own route bot is ours as well, also after the inbox was rebound to another.
      // Nor is a reply the channel refused, which reached nobody, nor a message this platform posted
      // under a user sender (a case opening).
      const page = rows.filter((m) =>
        m.externalError || m.platformSent
          ? false
          : m.senderType !== "agent_bot"
            ? true
            : identity.managedBotId !== null &&
              m.senderId !== params.routeBotId,
      );
      if (foreignReplyBoundary(page, identity) > params.messageId)
        return "answered";
      if (rows.length < CATCH_UP_PAGE) return null;
      cursor = rows.reduce((max, m) => Math.max(max, m.id), cursor);
    }
    return null;
  } catch (err) {
    logger.warn(
      "chatwoot recovery: could not read conversation %d to tell an unanswered message from a superseded one: %s",
      params.conversationId,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

// Whether the row carries a doubtful send's mark, read under a row lock held to the end of the caller's
// transaction: a mark written meanwhile waits for it.
async function markedLocked(
  db: Pick<PrismaClient, "$queryRaw">,
  deliveryRowId: bigint,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ marked: boolean }[]>`
    SELECT send_unconfirmed_at IS NOT NULL AS marked
    FROM chatwoot_webhook_deliveries
    WHERE id = ${deliveryRowId}
    FOR UPDATE`;
  return rows[0]?.marked === true;
}

// The outcomes that settle a ledger row's story, one of them once per row: a row found superseded is
// not reported unanswered by a later pass that could not read the conversation, nor the other way
// round. Keyed on `deliveryRowId`, since Chatwoot's delivery id is unique per instance only.
const DECIDING_OUTCOMES = [
  "unanswered",
  "memory_unrecovered",
  "media_unread",
  "superseded",
  "unconfirmed",
];

// Whether the row is decided: marked by a send that could not be confirmed, or closed by a deciding
// line of its own recovery.
async function decidedNow(
  db: Pick<PrismaClient, "executionLog" | "chatwootWebhookDelivery">,
  deliveryRowId: bigint,
): Promise<boolean> {
  const row = await db.chatwootWebhookDelivery.findUnique({
    where: { id: deliveryRowId },
    select: { sendUnconfirmedAt: true, receivedAt: true },
  });
  return (
    row?.sendUnconfirmedAt != null ||
    (await rowDecided(db, deliveryRowId, row?.receivedAt))
  );
}

// Whether a replay that left the row PROCESSED has said so: only that line tells the operator nothing
// revisits the row, so an earlier line deciding it does not stand in for this one.
async function leftProcessedSaid(
  db: Pick<PrismaClient, "executionLog">,
  deliveryRowId: bigint,
): Promise<boolean> {
  return (
    (await db.executionLog.findFirst({
      where: {
        stage: "delivery",
        AND: [
          { detail: { path: ["leftProcessed"], equals: true } },
          {
            detail: { path: ["deliveryRowId"], equals: String(deliveryRowId) },
          },
        ],
      },
      select: { id: true },
    })) !== null
  );
}

export async function rowDecided(
  db: Pick<PrismaClient, "executionLog">,
  deliveryRowId: bigint,
  // The row's receipt, when the caller has it: no line about the row predates it, and the bound lets
  // the (tenant, stage, created_at) index narrow the read to the row's own lifetime.
  since?: Date,
): Promise<boolean> {
  return (
    (await db.executionLog.findFirst({
      where: {
        stage: "delivery",
        ...(since !== undefined ? { createdAt: { gte: since } } : {}),
        AND: [
          {
            OR: DECIDING_OUTCOMES.map((o) => ({
              detail: { path: ["outcome"], equals: o },
            })),
          },
          {
            detail: { path: ["deliveryRowId"], equals: String(deliveryRowId) },
          },
        ],
      },
      select: { id: true },
    })) !== null
  );
}

// The reason the hand-over note gives when the recovery is what gave up.
export const RECOVERY_GAVE_UP =
  "as novas tentativas de responder à mensagem do cliente se esgotaram";

export async function announceUnanswered(
  tenantId: bigint,
  deliveryRowId: bigint,
  base: PrismaClient,
  opts: {
    leftProcessed?: boolean;
    makeClient?: RuntimeDeps["makeClient"];
    readConversation?: boolean;
  } = {},
): Promise<void> {
  try {
    const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.chatwootWebhookDelivery.findUnique({
        where: { id: deliveryRowId },
        select: {
          status: true,
          deliveryId: true,
          event: true,
          chatwootInstanceId: true,
          conversationId: true,
          inboundMessageId: true,
          routeObserved: true,
          routeAgentBotId: true,
          owesMemoryOnly: true,
          sendUnconfirmedAt: true,
          receivedAt: true,
          lateMediaUnread: true,
        },
      }),
    );
    if (row?.status !== (opts.leftProcessed ? "PROCESSED" : "DEAD")) return;
    // A delivery that owed only the agent's memory leaves nobody unanswered: what was lost is the
    // words in the memory, a degraded turn later and not a customer waiting, so it is a `warn` with its
    // own outcome.
    const reply = owesAReply(row);
    // Marked by a send that could not be confirmed: nobody is known to be waiting, and the mark carries
    // its own line. A memory loss is told apart from it, since the mark says nothing about memory.
    if (reply && row.sendUnconfirmedAt !== null) {
      // NOTE: its line, where the marker's was lost to a worker exit between the mark and the line.
      await ensureUnconfirmedLine({
        tenantId,
        conversationRowId: null,
        deliveryRowId,
        base,
      });
      return;
    }
    // Decided already: a re-run, or the dead-letter hook after the job's own end. Asked here as well
    // as under the lock below only to spare the Chatwoot read; the lock is what makes it once. A row
    // left PROCESSED asks only whether that was said.
    const said = (db: Pick<PrismaClient, "executionLog">) =>
      opts.leftProcessed
        ? leftProcessedSaid(db, deliveryRowId)
        : rowDecided(db, deliveryRowId, row.receivedAt);
    if (await runScopedOn(base, sysCtx(tenantId), said)) return;
    // Asked before the line, of the conversation and not the row (`supersededLive`). Where it
    // moved on, the line is `info` with `outcome: "superseded"`, which pages nobody: both outcomes
    // below describe a conversation that is still waiting on this message, and this one is not.
    // A voice note owed to memory is no customer waiting: a person's reply or a resolve answers the
    // customer, never the memory, so its loss is said whatever the conversation did since.
    const noteLost = !reply && row.lateMediaUnread === true;
    const supersededBy =
      !noteLost &&
      opts.readConversation !== false &&
      row.conversationId !== null &&
      row.inboundMessageId !== null
        ? await supersededLive({
            tenantId,
            instanceId: row.chatwootInstanceId,
            conversationId: row.conversationId,
            messageId: row.inboundMessageId,
            routeBotId: row.routeAgentBotId,
            base,
            makeClient: opts.makeClient,
          })
        : null;
    const outcome =
      supersededBy !== null
        ? "superseded"
        : reply
          ? "unanswered"
          : row.lateMediaUnread === true
            ? "media_unread"
            : "memory_unrecovered";
    // An observer's delivery belongs to the observer, named by the bot route the receiver recorded; the
    // inbox names the responder. A route bot no persona carries any more names nobody.
    const observerBotId =
      row.routeObserved === true ? row.routeAgentBotId : null;
    const [conv, observer] = await runScopedOn(base, sysCtx(tenantId), (db) =>
      Promise.all([
        row.conversationId === null
          ? null
          : db.conversation.findUnique({
              where: {
                tenantId_chatwootInstanceId_chatwootConversationId: {
                  tenantId,
                  chatwootInstanceId: row.chatwootInstanceId,
                  chatwootConversationId: row.conversationId,
                },
              },
              select: {
                id: true,
                inboxId: true,
                inbox: { select: { agentId: true } },
              },
            }),
        observerBotId === null
          ? null
          : db.chatwootAgentBot.findFirst({
              where: {
                tenantId,
                chatwootInstanceId: row.chatwootInstanceId,
                chatwootAgentBotId: observerBotId,
              },
              select: { agentId: true },
            }),
      ]),
    );
    // The customer is still waiting and nothing on our side will answer now: the conversation goes
    // to the team the way any lost turn does, note and hand-over. BEFORE the line, which is what
    // makes this row decided: a crash between the two then leaves the row undecided and the next
    // announcer hands over again, where the other order would leave the line standing and the
    // conversation with the bot for good. A second announcer cannot open it twice (the mirror claim
    // swaps `pending` once) and its note coalesces. Not from the dead-letter hook, which reads no
    // account by design and runs only when the account could not be read.
    if (
      opts.readConversation !== false &&
      outcome === "unanswered" &&
      row.conversationId !== null
    ) {
      const conversationId = row.conversationId;
      await announceFailedTurn({
        tenantId,
        instanceId: row.chatwootInstanceId,
        chatwootConversationId: conversationId,
        // The conversation is lost only if this was its newest message: a newer one has its own
        // delivery, live or still being recovered, and opening the conversation would stop it.
        assess: async () => {
          // Retired since (a turn answered the same message): nothing is lost any more.
          const still = await runScopedOn(base, sysCtx(tenantId), (db) =>
            db.chatwootWebhookDelivery.findUnique({
              where: { id: deliveryRowId },
              select: { status: true },
            }),
          );
          if (still?.status !== (opts.leftProcessed ? "PROCESSED" : "DEAD"))
            return { path: "job", deadLettered: false };
          const fence = await readDirectFence({
            tenantId,
            instanceId: row.chatwootInstanceId,
            chatwootConversationId: conversationId,
            triggerId: row.inboundMessageId,
            base,
            deps: opts.makeClient ? { makeClient: opts.makeClient } : undefined,
          });
          // Decided since the check above, asked after the last Chatwoot read: a turn whose send could
          // not be confirmed marked the row while this one read the conversation, and a hand-over now
          // asks for a second answer.
          if (
            await runScopedOn(base, sysCtx(tenantId), (db) =>
              decidedNow(db, deliveryRowId),
            )
          )
            return { path: "job", deadLettered: false };
          return { path: "direct", fence };
        },
        aboutMessageId: row.inboundMessageId,
        // For a conversation the mirror never learned, and only a route the receiver recorded as the
        // responder's: one with no stated role may be an observer's, which is not who answers.
        routeAgentBotId: respondingRouteBot(row),
        unlessDeliveryMarked: deliveryRowId,
        error: new Error(RECOVERY_GAVE_UP),
        base,
        deps: opts.makeClient ? { makeClient: opts.makeClient } : undefined,
      });
    }
    await writeFlowEvent(
      {
        tenantId,
        turnId: crypto.randomUUID(),
        source: "inbox",
        conversationId: conv?.id ?? null,
        agentId:
          row.routeObserved === true
            ? (observer?.agentId ?? null)
            : (conv?.inbox?.agentId ?? null),
        inboxId: conv?.inboxId ?? null,
        base,
      },
      {
        stage: "delivery",
        level:
          supersededBy !== null
            ? "info"
            : reply || outcome === "media_unread"
              ? "error"
              : "warn",
        status: supersededBy !== null ? "ok" : "error",
        detail: {
          outcome,
          ...(supersededBy !== null ? { supersededBy } : {}),
          deliveryEvent: row.event,
          deliveryId: row.deliveryId,
          deliveryRowId: String(deliveryRowId),
          messageId: row.inboundMessageId,
          conversationId: row.conversationId,
          ...(opts.leftProcessed ? { leftProcessed: true } : {}),
        },
        errorMessage:
          supersededBy !== null
            ? undefined
            : outcome === "media_unread"
              ? "The customer's voice note's words never reached the agent's memory: its recovery ended without a reading it could use. The unread-audio marker may still be queued for the memory, or lost with them."
              : !reply
                ? "The message never reached the agent's memory: its recovery ended without replaying it. This delivery owed the memory only, not a reply."
                : opts.leftProcessed
                  ? "The customer's message went unanswered: its recovery could not put the delivery back to DEAD, and nothing revisits it."
                  : "The customer's message went unanswered: its recovery ended and the delivery stays DEAD.",
      },
      {
        // Once per ledger row (not `deliveryId`: Chatwoot's id is unique per instance only), checked
        // and written under one lock: a late attempt and the dead-letter hook can race for it.
        once: {
          lockKey: decisionLockKey(deliveryRowId),
          // NOTE: and, for a reply loss, whether a doubtful send marked the row since the first look:
          // its line may still be on its way, and the mark alone says nobody is known to be waiting.
          // The row is locked until this line commits, so a mark either lands before the read or
          // waits for the line, and its own line then says the doubt after it.
          already: async (db) =>
            (await said(db)) ||
            (reply && (await markedLocked(db, deliveryRowId))),
        },
      },
    );
  } catch (err) {
    logger.error(
      { err },
      "chatwoot recovery: could not write the unanswered line for delivery row %s",
      String(deliveryRowId),
    );
  }
}

// A recovery that died never reached `announceUnanswered` (an account it could not read on every
// attempt, a crash), and the sweep's line was `info` because it was coming. Its death is announced like
// every kind's, re-arm suppression included (`announceJobDeath`), and when that line was owed and the
// row is still DEAD, the delivery's own line says the customer went unanswered. Without the live
// read: the scheduler runs these hooks one after another before it claims anything, with no deadline,
// and a job that died mostly could not reach the account anyway.
export async function announceDeadRecovery(
  job: ClaimedJob,
  error: string,
  base: PrismaClient,
): Promise<void> {
  if (!(await announceJobDeath(job, error, base))) return;
  const deliveryRowId = readDeliveryRowId(job.payload);
  if (deliveryRowId !== null)
    await announceUnanswered(job.tenantId, deliveryRowId, base, {
      readConversation: false,
    });
}

let registered = false;
export function registerDeliveryRecoveryHandler(): void {
  if (registered) return;
  registerJobHandler("DELIVERY_RECOVERY", deliveryRecoveryHandler);
  registerDeadLetterHandler("DELIVERY_RECOVERY", announceDeadRecovery);
  registered = true;
}

// The fork's `MessageFinder::CATCH_UP_LIMIT`: a full catch-up read may have more behind it.
const CATCH_UP_PAGE = 100;

function mergeById(
  page: ReturnType<typeof parseChatwootMessages>,
  more: ReturnType<typeof parseChatwootMessages>,
): ReturnType<typeof parseChatwootMessages> {
  if (more.length === 0) return page;
  const known = new Set(page.map((m) => m.id));
  return [...page, ...more.filter((m) => !known.has(m.id))];
}
