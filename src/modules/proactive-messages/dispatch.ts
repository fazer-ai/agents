import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { armIngest } from "@/graph/ingest-job";
import {
  clearTurnOwning,
  markTurnOwning,
  type ThreadOwner,
  type TurnHold,
  turnWaitDeadline,
  waitForTurnToClear,
} from "@/graph/thread-claim";
import { DEFAULT_TIMEZONE } from "@/graph/time";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { readLimitsConfig } from "@/modules/agents/limits";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import {
  loadedResponder,
  responderOf,
  responderSelect,
} from "@/modules/conversations/responder";
import { readMemoryConfig } from "@/modules/memory/settings";
import { sendWithinProactiveLimit } from "@/modules/proactive-limit/service";
import { PROACTIVE_SEND_ID_PREFIX } from "@/modules/proactive-messages/definition";
import { requestEnded, sendProvenUnwritten } from "@/modules/split/service";
import { emitOutbound } from "@/modules/webhooks/outbound/service";
import {
  inboxContentKind,
  type LocatedConversation,
  type ProactiveChannel,
  type ProactiveInbox,
  SendNotStartedError,
  type TextReach,
} from "./channel";
import { chatwootProactiveChannel } from "./chatwoot-channel";
import {
  contentOf,
  missingDataFields,
  normalizePhone,
  type ProactiveContent,
  readProactiveOptions,
  readStoredContents,
  renderProactiveText,
  SENT_STATUSES,
} from "./definition";
import { publicFailureReason } from "./failure-reason";
import { renderRefusedRecord, renderSendRecord } from "./record";
import {
  buildProactivePayload,
  proactiveOptionsProblem,
  proactiveTemplateProblem,
} from "./template";

// One proactive message fired by an external system (docs/proactive-messages.md): read on the
// receptor, answered at once, and sent after the ack. The dispatch row is the record of the event:
// its `event_id` is the idempotency key, and its status is what the sender reads back.

// The receptor's two kinds. The event, and the question about one.
export const PROACTIVE_MESSAGE_KIND = "proactive_message";
export const PROACTIVE_STATUS_KIND = "proactive_message.status";

export function isProactiveKind(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const kind = (body as { kind?: unknown }).kind;
  return kind === PROACTIVE_MESSAGE_KIND || kind === PROACTIVE_STATUS_KIND;
}

// Statuses, in the order a dispatch walks them. `refused` is the synchronous answer (nothing was
// recorded as sent), `not_sent` a gate that stopped it after the ack, `failed` the channel's no.
export type DispatchStatus =
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "refused"
  | "not_sent";

const DELIVERY_ORDER: Record<string, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
};

const EVENT_ID_MAX = 512;
const KEY_ECHO_MAX = 64;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// What the sender reads about a dispatch, on the answer to the event and to a status question.
export interface DispatchView {
  deliveryId: string;
  eventId: string;
  key: string;
  status: string;
  reason: string | null;
}

function view(r: {
  id: bigint;
  eventId: string;
  definitionKey: string;
  status: string;
  reason: string | null;
}): DispatchView {
  return {
    deliveryId: String(r.id),
    eventId: r.eventId,
    key: r.definitionKey,
    status: r.status,
    reason: r.reason === null ? null : publicFailureReason(r.reason),
  };
}

export type ProactiveReceipt =
  // Accepted for the send after the ack. `inboundDeliveryId` is the row the receptor dispatches.
  | {
      outcome: "queued" | "duplicate";
      dispatch: DispatchView;
      inboundDeliveryId: bigint | null;
    }
  | { outcome: "refused"; dispatch: DispatchView }
  | { outcome: "status"; dispatch: DispatchView | null }
  // No `event_id` to record anything under.
  | { outcome: "invalid"; reason: string };

// The inbound row the receptor dispatches, written by the receptor's own writer (its dedupe and
// storable-payload rules).
export type PersistDelivery = (row: {
  externalId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
}) => Promise<{ id: bigint; duplicate: boolean }>;

function eventIdOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (v.length === 0 || v.length > EVENT_ID_MAX) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a NUL cannot be stored in Postgres text.
  if (/\u0000/.test(v)) return null;
  return v;
}

function plainObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

export async function receiveProactive(p: {
  tenantId: bigint;
  integrationInstanceId: bigint;
  body: Record<string, unknown>;
  persistDelivery: PersistDelivery;
  base?: PrismaClient;
}): Promise<ProactiveReceipt> {
  const base = p.base ?? basePrisma;
  const eventId = eventIdOf(p.body.event_id);
  if (eventId === null)
    return {
      outcome: "invalid",
      reason: "event_id must be a non-blank string of up to 512 characters",
    };
  const existing = () =>
    runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.proactiveDispatch.findUnique({
        where: {
          tenantId_integrationInstanceId_eventId: {
            tenantId: p.tenantId,
            integrationInstanceId: p.integrationInstanceId,
            eventId,
          },
        },
      }),
    );

  if (p.body.kind === PROACTIVE_STATUS_KIND) {
    const row = await existing();
    return { outcome: "status", dispatch: row ? view(row) : null };
  }

  const key = typeof p.body.message === "string" ? p.body.message.trim() : "";
  const to = plainObject(p.body.to);
  const phone = typeof to?.phone === "string" ? normalizePhone(to.phone) : null;
  const dataRaw = p.body.data === undefined ? {} : plainObject(p.body.data);

  const prior = await existing();
  if (prior) return duplicateOf(prior, phone, dataRaw ?? {}, p);

  const definition = key
    ? await runScopedOn(base, sysCtx(p.tenantId), (db) =>
        db.proactiveMessageDefinition.findUnique({
          where: { tenantId_key: { tenantId: p.tenantId, key } },
          select: {
            id: true,
            key: true,
            template: true,
            text: true,
            updatedAt: true,
            inbox: { select: { channelType: true, provider: true } },
          },
        }),
      )
    : null;
  const content = definition ? readContent(definition) : null;

  // The refusals, in the order a sender fixes them: which message, where it goes, to whom, with what.
  let refusal: string | null = null;
  if (!definition) refusal = "unknown_key";
  else if (
    !content ||
    !definition.inbox ||
    inboxContentKind(definition.inbox) !== content.kind
  )
    refusal = "unsupported_inbox";
  else if (phone === null) refusal = "invalid_phone";
  else if (dataRaw === null) refusal = "invalid_data";
  else {
    const missing = missingDataFields(content, dataRaw);
    if (missing.length > 0) refusal = `missing_field: ${missing.join(", ")}`;
  }

  const row = await createDispatch(base, p, {
    eventId,
    definitionId: definition?.id ?? null,
    definitionRevision: definition?.updatedAt ?? null,
    definitionKey: clipText(definition?.key ?? key, KEY_ECHO_MAX),
    status: refusal === null ? "queued" : "refused",
    reason: refusal,
  });
  if (row.duplicate) return duplicateOf(row.row, phone, dataRaw ?? {}, p);
  if (refusal !== null) return { outcome: "refused", dispatch: view(row.row) };
  const deliveryId = await queueDelivery(
    base,
    p,
    row.row.id,
    eventId,
    phone as string,
    dataRaw ?? {},
  );
  return {
    outcome: "queued",
    dispatch: view(row.row),
    inboundDeliveryId: deliveryId,
  };
}

// What a stored definition sends, or null when it holds nothing this version can read.
function readContent(d: { template: unknown; text: string | null }) {
  return contentOf(readStoredContents(d));
}

type DispatchRow = NonNullable<
  Awaited<ReturnType<PrismaClient["proactiveDispatch"]["findUnique"]>>
>;

async function createDispatch(
  base: PrismaClient,
  p: { tenantId: bigint; integrationInstanceId: bigint },
  d: {
    eventId: string;
    definitionId: bigint | null;
    definitionRevision: Date | null;
    definitionKey: string;
    status: string;
    reason: string | null;
  },
): Promise<{ row: DispatchRow; duplicate: boolean }> {
  try {
    const row = await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.proactiveDispatch.create({
        data: {
          tenantId: p.tenantId,
          integrationInstanceId: p.integrationInstanceId,
          ...d,
        },
      }),
    );
    return { row, duplicate: false };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const row = await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.proactiveDispatch.findUniqueOrThrow({
        where: {
          tenantId_integrationInstanceId_eventId: {
            tenantId: p.tenantId,
            integrationInstanceId: p.integrationInstanceId,
            eventId: d.eventId,
          },
        },
      }),
    );
    return { row, duplicate: true };
  }
}

// The inbound row the receptor dispatches, keyed by the event so a replay finds the same one. An
// ordinary event received before the `proactive:` prefix was reserved (../integrations/mappers.ts) may
// own that key, and then the row takes one that names the dispatch too. The
// phone and the data ride on it, since the dispatch row keeps neither: the customer's number and the
// business system's data stay where the receptor already keeps a sender's payload.
async function queueDelivery(
  base: PrismaClient,
  p: {
    tenantId: bigint;
    persistDelivery: PersistDelivery;
  },
  dispatchId: bigint,
  eventId: string,
  phone: string,
  data: Record<string, unknown>,
  // The row the dispatch names now, which this one replaces. Null for a dispatch that names none.
  linked: bigint | null = null,
): Promise<bigint> {
  const persist = (dedupeKey: string) =>
    p.persistDelivery({
      externalId: eventId,
      dedupeKey,
      payload: {
        kind: PROACTIVE_MESSAGE_KIND,
        dispatchId: String(dispatchId),
        phone,
        data,
      },
    });
  let delivery = await persist(`proactive:${eventId}`);
  if (
    delivery.duplicate &&
    !carriesDispatch(
      await readInbound(base, p.tenantId, delivery.id),
      dispatchId,
    )
  )
    delivery = await persist(`proactive:${eventId}#${dispatchId}`);
  await runScopedOn(base, sysCtx(p.tenantId), (db) =>
    db.proactiveDispatch.updateMany({
      where: { id: dispatchId, inboundDeliveryId: linked },
      data: { inboundDeliveryId: delivery.id },
    }),
  );
  return delivery.id;
}

function readInbound(base: PrismaClient, tenantId: bigint, id: bigint) {
  return runScopedOn(base, sysCtx(tenantId), (db) =>
    db.inboundDelivery.findUnique({
      where: { id },
      select: { payload: true, receivedAt: true, contentClearedAt: true },
    }),
  );
}

// Whether an inbound row is the one that carries this dispatch, and not another event's.
function carriesDispatch(
  row: Awaited<ReturnType<typeof readInbound>>,
  dispatchId: bigint,
): boolean {
  const payload = row?.payload as Record<string, unknown> | null | undefined;
  return (
    payload?.kind === PROACTIVE_MESSAGE_KIND &&
    payload.dispatchId === String(dispatchId)
  );
}

// Whether the row a dispatch names is some other event's, or gone: nothing will ever send it from there.
// A row whose payload the retention cleared no longer says whose it was, but one received before the
// dispatch existed cannot be its own.
async function namesForeignDelivery(
  base: PrismaClient,
  tenantId: bigint,
  dispatch: DispatchRow,
  deliveryId: bigint,
): Promise<boolean> {
  const row = await readInbound(base, tenantId, deliveryId);
  if (row === null) return true;
  if (row.contentClearedAt !== null) return row.receivedAt < dispatch.createdAt;
  return !carriesDispatch(row, dispatch.id);
}

// A replay of an event already recorded: the same answer, and nothing sent again. A dispatch that was
// accepted and lost its inbound row (a crash between the two writes, or a link to another event's row)
// gets it now, from the replay's own body, which is the same event.
async function duplicateOf(
  row: DispatchRow,
  phone: string | null,
  data: Record<string, unknown>,
  p: {
    tenantId: bigint;
    persistDelivery: PersistDelivery;
    base?: PrismaClient;
  },
): Promise<ProactiveReceipt> {
  if (row.status === "refused")
    return { outcome: "refused", dispatch: view(row) };
  const base = p.base ?? basePrisma;
  let deliveryId = row.inboundDeliveryId;
  if (
    row.status === "queued" &&
    phone !== null &&
    (deliveryId === null ||
      (await namesForeignDelivery(base, p.tenantId, row, deliveryId)))
  )
    deliveryId = await queueDelivery(
      base,
      p,
      row.id,
      row.eventId,
      phone,
      data,
      deliveryId,
    );
  return {
    outcome: "duplicate",
    dispatch: view(row),
    inboundDeliveryId: deliveryId,
  };
}

export interface ProactiveDispatchDeps {
  // The channel the agent's dispatch goes out on. Defaults to Chatwoot.
  channel?: (p: { tenantId: bigint; agentId: bigint }) => ProactiveChannel;
  now?: () => Date;
  // When to stop waiting for a turn in flight. Defaults to the nudge's own wait, cut to
  // PROACTIVE_TURN_WAIT_MAX_MS.
  turnDeadline?: () => number;
  waitForTurn?: typeof waitForTurnToClear;
  arm?: typeof armIngest;
}

// The longest a dispatch waits for a turn in flight before it stands down. Well inside the inbound
// claim's own deadline (four minutes, under the five-minute window after which the sweep may take the
// delivery over), so the send never happens after another run could have found the dispatch claimed
// and ended it `interrupted`.
export const PROACTIVE_TURN_WAIT_MAX_MS = 2 * 60_000;

// How long a queued ingestion of a send record may go unconfirmed before a later look at the dispatch
// queues it again: a worker of an earlier release drops a `proactive_record` it cannot read.
export const RECORD_REARM_AFTER_MS = 10 * 60_000;

// The send record the agent's history owes, encrypted on the dispatch (`recordSecret`) with the send's
// id, before the template goes out, so neither a lost answer nor a crash after the send can lose it.
// The message id is the dispatch's own `chatwootMessageId`, known after the send or from the channel's
// report on the send id.
interface PendingRecord {
  instanceId: string;
  conversationId: number;
  contactInboxId: number;
  graphThreadId: string;
  agentId: string;
  compactionEnabled: boolean;
  text: string;
  sentAt: string;
  answerUntil: string;
}

// Why an agent may not send as the definition's agent on its inbox right now, or null when it may. Read
// at the start of a dispatch and again right before the send, since a turn wait can be long: a
// disabled agent, a monitoring one (it never writes to a customer), or an inbox now answered by
// another agent (the reply would reach that one, with no record of the send).
function standingRefusal(
  agent: { id: bigint; enabled: boolean; mode: string },
  // Who answers there. Undefined when the definition's inbox is gone, which is refused elsewhere.
  answering: bigint | null | undefined,
): string | null {
  if (!agent.enabled) return "agent_disabled";
  if (isMonitoring(agent.mode)) return "agent_monitoring";
  if (answering !== undefined && answering !== agent.id) return "inbox_rebound";
  return null;
}

function proactiveSendId(dispatchId: bigint): string {
  return `${PROACTIVE_SEND_ID_PREFIX}${dispatchId}:${randomUUID()}`;
}

// Everything a dispatch read before the turn wait that decides whether, where, as whom and what it
// sends, so the same reads right before the send can be held to it. Each part names the reason a
// difference ends the dispatch with.
interface SendSnapshot {
  agent_changed: unknown;
  mode_changed: unknown;
  binding_changed: unknown;
  definition_changed: unknown;
  conversation_changed: unknown;
}

type DefinitionRead = NonNullable<
  Awaited<ReturnType<typeof readDispatchDefinition>>
>;

type MirrorRead = Awaited<ReturnType<typeof readMirror>>;

// The conversation part reads what the mirror says, and what the dispatch located where the mirror
// has nothing yet (a conversation the dispatch just opened, whose mirror a webhook may write during the
// wait): the inbox, the contact-inbox pairing the thread is derived from, and the test activation.
function sendSnapshot(
  def: DefinitionRead,
  mirror: MirrorRead,
  conv: LocatedConversation,
): SendSnapshot {
  return {
    agent_changed: {
      id: def.agent.id,
      enabled: def.agent.enabled,
      settings: def.agent.settings,
      businessHoursId: def.agent.businessHoursId,
    },
    mode_changed: def.agent.mode,
    binding_changed: def.inbox,
    definition_changed: {
      updatedAt: def.updatedAt.toISOString(),
      name: def.name,
      key: def.key,
      description: def.description,
      template: def.template,
      text: def.text,
      options: def.options,
      answerWindowHours: def.answerWindowHours,
    },
    conversation_changed: {
      instance: conv.chatwootInstanceId,
      conversation: conv.chatwootConversationId,
      inboxId: mirror?.inboxId ?? def.inbox?.id ?? null,
      pairing: mirror?.contactInboxId ?? conv.contactInboxId,
      testActivatedAt: mirror?.testActivatedAt?.toISOString() ?? null,
    },
  };
}

// The first part of the snapshot that differs, by its reason, or null when none does.
function snapshotChange(a: SendSnapshot, b: SendSnapshot): string | null {
  const canon = (v: unknown) =>
    JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
  for (const k of Object.keys(a) as Array<keyof SendSnapshot>)
    if (canon(a[k]) !== canon(b[k])) return k;
  return null;
}

// The dispatch's definition as it stands, with the revision the receptor accepted the event on.
function readDispatchDefinition(db: ScopedDb, dispatchId: bigint) {
  return db.proactiveDispatch
    .findUniqueOrThrow({
      where: { id: dispatchId },
      select: {
        definitionRevision: true,
        definition: {
          select: {
            name: true,
            key: true,
            description: true,
            template: true,
            text: true,
            options: true,
            answerWindowHours: true,
            updatedAt: true,
            agent: {
              select: {
                id: true,
                enabled: true,
                mode: true,
                settings: true,
                businessHoursId: true,
              },
            },
            // biome-ignore lint/plugin/one-conversation-responder: the inbox the definition sends from is still bound to the definition's agent.
            inbox: {
              select: {
                id: true,
                agentId: true,
                chatwootInstanceId: true,
                chatwootInboxId: true,
                channelType: true,
                provider: true,
              },
            },
          },
        },
      },
    })
    .then((r) =>
      r.definition
        ? { ...r.definition, acceptedRevision: r.definitionRevision }
        : null,
    );
}

function readMirror(db: ScopedDb, conv: LocatedConversation) {
  return db.conversation.findFirst({
    where: {
      chatwootInstanceId: conv.chatwootInstanceId,
      chatwootConversationId: conv.chatwootConversationId,
    },
    select: { inboxId: true, contactInboxId: true, testActivatedAt: true },
  });
}

// The dispatch still owes something after its attempts with the thread held: the record of a send that
// went out, or how the send ended. The throw leaves the inbound delivery to the sweep, whose re-run
// settles it.
class LeftOwingError extends Error {
  constructor(readonly owed: unknown) {
    super("the dispatch is left to a later run");
  }
}

function channelFor(
  base: PrismaClient,
  tenantId: bigint,
  agentId: bigint,
  deps?: ProactiveDispatchDeps,
): ProactiveChannel {
  return (
    deps?.channel?.({ tenantId, agentId }) ??
    chatwootProactiveChannel({ tenantId, agentId, deps: { base } })
  );
}

// The send after the ack, run by the receptor's dispatch of the inbound row. At most once: the row
// moves from `queued` to `sending` before anything reaches the channel, and nothing posts the template
// twice. A dispatch found `sending` (a run that died, or a send whose answer was lost) is settled by
// reading the conversation back for its send id: found, it is sent; proven absent, failed; unreadable,
// failed `send_unconfirmed`, which a later report of the channel under the send id still turns into
// `sent`. What can throw is the send record's ingestion after a send, which leaves the inbound
// delivery to be run again, and that run queues the record it still owes.
export async function runProactiveDispatch(p: {
  tenantId: bigint;
  dispatchId: bigint;
  // The inbound delivery that runs it. Its payload holds the data a tap or a tool reads later.
  deliveryId: bigint;
  phone: string;
  data: Record<string, unknown>;
  base?: PrismaClient;
  deps?: ProactiveDispatchDeps;
  // The inbound delivery's deadline: past it the send does not start.
  signal?: AbortSignal;
}): Promise<DispatchStatus> {
  const base = p.base ?? basePrisma;
  const now = p.deps?.now ?? (() => new Date());
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, sysCtx(p.tenantId), fn);

  const claimed = await scoped((db) =>
    db.proactiveDispatch.updateMany({
      where: { id: p.dispatchId, status: "queued" },
      // NOTE: the link again, in the same write as the claim: a stop between the two writes of
      // `queueDelivery` leaves it null, and the send would go out with no data behind it.
      data: { status: "sending", inboundDeliveryId: p.deliveryId },
    }),
  );
  if (claimed.count === 0) {
    const row = await scoped((db) =>
      db.proactiveDispatch.findUnique({
        where: { id: p.dispatchId },
        select: { status: true },
      }),
    );
    if (row?.status === "sending")
      return settledStatus(
        await settleSending(base, p.tenantId, p.dispatchId, null, p.deps),
      );
    await armPendingRecord(base, p.tenantId, p.dispatchId, p.deps?.arm);
    return (row?.status ?? "failed") as DispatchStatus;
  }

  try {
    return await dispatchClaimed(p, base, now);
  } catch (err) {
    if (err instanceof LeftOwingError) throw err.owed;
    logger.error(
      { err, dispatchId: String(p.dispatchId) },
      "proactive message: the dispatch failed",
    );
    return settledStatus(
      await settleSending(base, p.tenantId, p.dispatchId, err, p.deps),
    );
  }
}

// What a send without an answer came to. `landed` is false only when nothing reached the conversation:
// a send nobody could confirm may have. `recordOwed` is the failure that kept its record from being
// queued, which leaves the inbound delivery to be run again.
interface SettledSend {
  status: DispatchStatus;
  landed: boolean;
  recordOwed?: { error: unknown };
}

function settledStatus(s: SettledSend): DispatchStatus {
  if (s.recordOwed) throw s.recordOwed.error;
  return s.status;
}

// Whether a send that threw is proven to have written nothing.
function unwritten(err: unknown): boolean {
  return err instanceof SendNotStartedError || sendProvenUnwritten(err);
}

// How far this run got with the send: whether the request was made, and what the channel answered.
interface SendProgress {
  posted: boolean;
  answer: { messageId: number | null } | null;
}

// Ends a dispatch left `sending` by a throw (`err`) or by a run that died (`err` null). Nothing posted
// the template unless the send id was written, so without one it failed. With one, a send the channel
// answered is sent, one this run never made or the channel proved unwritten failed, and for any other
// the conversation is read back. Not finding it settles nothing while the request may still be running
// on the other side (an error that does not prove it ended). The channel's own report on the send may end the row at any point here, and then that is the
// answer.
async function settleSending(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
  err: unknown,
  deps?: ProactiveDispatchDeps,
  progress: SendProgress = { posted: false, answer: null },
): Promise<SettledSend> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.proactiveDispatch.findUnique({
      where: { id: dispatchId },
      select: {
        status: true,
        sendId: true,
        recordSecret: true,
        chatwootInstanceId: true,
        chatwootConversationId: true,
      },
    }),
  );
  // Deleted with its integration meanwhile: there is nothing to end, and the message may have landed.
  if (!row) return { status: "failed", landed: !unwritten(err) };
  const reported = async (): Promise<SettledSend> => {
    const recordOwed = await armPendingRecord(
      base,
      tenantId,
      dispatchId,
      deps?.arm,
    ).then(
      () => undefined,
      (error: unknown) => ({ error }),
    );
    return {
      status: await currentStatus(base, tenantId, dispatchId),
      landed: true,
      ...(recordOwed ? { recordOwed } : {}),
    };
  };
  if (row.status !== "sending") return reported();
  const end = async (
    reason: string,
    opts?: { keepRecord?: boolean },
  ): Promise<SettledSend> =>
    (await finish(base, tenantId, dispatchId, "failed", reason, opts))
      ? { status: "failed", landed: opts?.keepRecord === true }
      : reported();
  const reason =
    err === null
      ? "interrupted"
      : clipText(
          `channel_error: ${err instanceof Error ? err.message : String(err)}`,
          500,
        );
  if (
    row.sendId === null ||
    row.recordSecret === null ||
    row.chatwootInstanceId === null ||
    row.chatwootConversationId === null ||
    (err !== null && (!progress.posted || unwritten(err)))
  )
    return end(reason);
  const draft = decryptJson<PendingRecord>(row.recordSecret);
  if (progress.answer !== null) {
    const { messageId } = progress.answer;
    await markSent(base, tenantId, dispatchId, messageId, draft, ["sending"]);
    return reported();
  }
  const found = await channelFor(
    base,
    tenantId,
    // biome-ignore lint/plugin/no-bigint-cast: written from a bigint by this module.
    BigInt(draft.agentId),
    deps,
  ).findSent(
    {
      chatwootInstanceId: row.chatwootInstanceId,
      chatwootConversationId: row.chatwootConversationId,
    },
    row.sendId,
  );
  if (found.known && found.id !== null) {
    await markSent(base, tenantId, dispatchId, found.id, draft, ["sending"]);
    return reported();
  }
  return found.known && (err === null || requestEnded(err))
    ? end(reason)
    : end("send_unconfirmed", { keepRecord: true });
}

// The send landed: `sent`, from one of `from`, with the message id when it is known. The send record
// was written with the send id, so nothing else is owed here but its ingestion.
async function markSent(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
  messageId: number | null,
  draft: Pick<PendingRecord, "sentAt" | "answerUntil">,
  from: string[],
): Promise<boolean> {
  const moved = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.proactiveDispatch.updateMany({
      where: { id: dispatchId, status: { in: from } },
      data: {
        status: "sent",
        reason: null,
        sentAt: new Date(draft.sentAt),
        answerUntil: new Date(draft.answerUntil),
        ...(messageId !== null ? { chatwootMessageId: messageId } : {}),
      },
    }),
  );
  return moved.count > 0;
}

// Queues the send record the dispatch owes into the agent's thread. Nothing is owed by a dispatch that
// did not send, whose record was already written (`recordIngestedAt`), or whose message id is not known
// yet (the channel's report on the send id links it, and asks again). A record queued less than
// RECORD_REARM_AFTER_MS ago is left to that job. Throws when the queueing fails, and the record stays
// owed.
async function armPendingRecord(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
  arm: typeof armIngest = armIngest,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), async (db) => {
    // Held to the end: a refusal waits for it, and then finds a record queued to correct.
    await db.$queryRaw`
      SELECT id FROM proactive_dispatches WHERE id = ${dispatchId} FOR UPDATE`;
    const row = await db.proactiveDispatch.findUnique({
      where: { id: dispatchId },
      select: {
        status: true,
        recordSecret: true,
        recordArmedAt: true,
        recordIngestedAt: true,
        chatwootMessageId: true,
      },
    });
    if (
      !row?.recordSecret ||
      row.recordIngestedAt ||
      row.chatwootMessageId === null ||
      !SENT_STATUSES.includes(row.status)
    )
      return;
    if (
      row.recordArmedAt &&
      Date.now() - row.recordArmedAt.getTime() < RECORD_REARM_AFTER_MS
    )
      return;
    const r = decryptJson<PendingRecord>(row.recordSecret);
    await arm({
      tenantId,
      // biome-ignore lint/plugin/no-bigint-cast: written from a bigint by this module.
      instanceId: BigInt(r.instanceId),
      conversationId: r.conversationId,
      contactInboxId: r.contactInboxId,
      graphThreadId: r.graphThreadId,
      messageId: row.chatwootMessageId,
      role: "proactive_record",
      record: {
        dispatchId: String(dispatchId),
        answerUntil: new Date(r.answerUntil),
      },
      text: r.text,
      sentAt: new Date(r.sentAt),
      // biome-ignore lint/plugin/no-bigint-cast: written from a bigint by this module.
      agentId: BigInt(r.agentId),
      compactionEnabled: r.compactionEnabled,
      db,
    });
    await db.proactiveDispatch.update({
      where: { id: dispatchId },
      data: { recordArmedAt: new Date() },
    });
  });
}

// A message the channel refused after its record was queued or written: queues the record that says so
// in that one's place, in the transaction that records the refusal, so neither stands without the
// other. Nothing to correct when no record of it was queued.
async function armRefusedRecord(
  db: ScopedDb,
  dispatchId: bigint,
  arm: typeof armIngest = armIngest,
): Promise<void> {
  const row = await db.proactiveDispatch.findUnique({
    where: { id: dispatchId },
    select: {
      tenantId: true,
      chatwootInstanceId: true,
      chatwootConversationId: true,
      chatwootMessageId: true,
      recordArmedAt: true,
      recordIngestedAt: true,
      sentAt: true,
      createdAt: true,
      definitionKey: true,
      definition: {
        select: { name: true, agent: { select: { id: true, settings: true } } },
      },
    },
  });
  if (
    !row ||
    (row.recordArmedAt === null && row.recordIngestedAt === null) ||
    row.chatwootInstanceId === null ||
    row.chatwootConversationId === null ||
    row.chatwootMessageId === null
  )
    return;
  const mirror = await db.conversation.findFirst({
    where: {
      chatwootInstanceId: row.chatwootInstanceId,
      chatwootConversationId: row.chatwootConversationId,
    },
    select: { contactInboxId: true, ...responderSelect({}) },
  });
  // A deleted definition names no agent, and the inbox still does.
  const answering = loadedResponder(mirror).agentId;
  const agent =
    row.definition?.agent ??
    (answering === null
      ? null
      : await db.agent.findUnique({
          where: { id: answering },
          select: { id: true, settings: true },
        }));
  if (!agent || mirror?.contactInboxId == null) {
    logger.warn(
      { dispatchId: String(dispatchId) },
      "proactive message: a refused send stays in the agent's history as received (no pairing or no agent on the mirror)",
    );
    return;
  }
  await arm({
    tenantId: row.tenantId,
    instanceId: row.chatwootInstanceId,
    conversationId: row.chatwootConversationId,
    contactInboxId: mirror.contactInboxId,
    graphThreadId: contactInboxThreadId(
      row.tenantId,
      row.chatwootInstanceId,
      mirror.contactInboxId,
    ),
    messageId: row.chatwootMessageId,
    role: "proactive_record",
    record: {
      dispatchId: String(dispatchId),
      answerUntil: null,
      refused: true,
    },
    text: renderRefusedRecord({
      name: row.definition?.name ?? row.definitionKey,
      key: row.definitionKey,
    }),
    sentAt: row.sentAt ?? row.createdAt,
    agentId: agent.id,
    compactionEnabled: readMemoryConfig(agent.settings).compaction.enabled,
    db,
  });
}

// Whether the conversation takes the message now. A template goes out whatever the window. A text needs
// the channel's yes where only an existing conversation is reached, and elsewhere only the absence of a no.
function takesContent(
  kind: "template" | "text",
  reach: TextReach,
  canReply: boolean | null,
): boolean {
  if (kind === "template") return true;
  return reach === "existing_conversation"
    ? canReply === true
    : canReply !== false;
}

// The message a dispatch sends: the text the customer reads, and its send. `problem` says why the
// template cannot go out. The fields are already known to be there.
async function outgoingMessage(
  channel: ProactiveChannel,
  inbox: ProactiveInbox,
  def: { options: unknown },
  content: ProactiveContent,
  data: Record<string, unknown>,
): Promise<
  | {
      text: string;
      send: (
        conversation: LocatedConversation,
        sendId: string,
      ) => Promise<{ messageId: number | null }>;
    }
  | { problem: string }
> {
  if (content.kind === "text") {
    const text = renderProactiveText(content.text, data);
    if (text === null) return { problem: "a field has no value" };
    return { text, send: (c, sendId) => channel.sendText(c, text, sendId) };
  }
  const { template } = content;
  const defs = await channel.templates(inbox);
  const problem = proactiveTemplateProblem(template, defs);
  if (problem) return { problem: problem.message };
  // The options against the same templates: a save made while they could not be read went through
  // unchecked, and a tap on a button whose option reads another button's text would run that one's
  // action.
  const optionsProblem = proactiveOptionsProblem(
    template,
    readProactiveOptions(def.options),
    defs,
  );
  if (optionsProblem) return { problem: optionsProblem.message };
  const payload = buildProactivePayload(template, data, defs);
  if (!payload) return { problem: "a variable has no value" };
  return {
    text: payload.content,
    send: (c, sendId) => channel.sendTemplate(c, payload, sendId),
  };
}

async function dispatchClaimed(
  p: {
    tenantId: bigint;
    dispatchId: bigint;
    phone: string;
    data: Record<string, unknown>;
    deps?: ProactiveDispatchDeps;
    signal?: AbortSignal;
  },
  base: PrismaClient,
  now: () => Date,
): Promise<DispatchStatus> {
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, sysCtx(p.tenantId), fn);
  const end = async (status: "failed" | "not_sent", reason: string) => {
    await finish(base, p.tenantId, p.dispatchId, status, reason);
    return status;
  };
  const readDefinition = () =>
    scoped((db) => readDispatchDefinition(db, p.dispatchId));

  const def = await readDefinition();
  if (!def) return end("not_sent", "definition_deleted");
  // The message the receptor accepted is the one sent: an edit since then (a crash before this run, a
  // sweep that ran it later) is a different message from the one the sender asked for.
  if (
    def.acceptedRevision !== null &&
    def.acceptedRevision.getTime() !== def.updatedAt.getTime()
  )
    return end("not_sent", "definition_changed");
  const agent = def.agent;
  // biome-ignore lint/plugin/one-conversation-responder: before there is a conversation, the inbox the definition sends from is still its agent's.
  const refusal = standingRefusal(agent, def.inbox?.agentId);
  if (refusal) return end("not_sent", refusal);
  const content = readContent(def);
  const inbox: ProactiveInbox | null = def.inbox;
  const channel = channelFor(base, p.tenantId, agent.id, p.deps);
  if (!content || !inbox || inboxContentKind(inbox) !== content.kind)
    return end("failed", "unsupported_inbox");
  const missing = missingDataFields(content, p.data);
  if (missing.length > 0)
    return end("failed", `missing_field: ${missing.join(", ")}`);

  const message = await outgoingMessage(channel, inbox, def, content, p.data);
  if ("problem" in message)
    return end("failed", `template_unusable: ${message.problem}`);
  // A text goes to a customer with no conversation only where the channel lets the business write first.
  // Anywhere else nothing is opened, which would only leave an empty conversation behind.
  const reach =
    content.kind === "text" ? await channel.textReach(inbox) : "anyone";
  if (reach === null) return end("failed", "unsupported_inbox");

  // The test gate, judged on the conversation the send goes to: a test agent reaches only an existing
  // conversation where the test was switched on, and that same conversation is the one used, never a
  // second lookup that could pick or open another. A contact or a conversation it would have to open
  // is outside the gate.
  let located: LocatedConversation | null;
  if (agent.mode === "test") {
    located = await channel.locateConversation({
      inbox,
      phone: p.phone,
      open: false,
      reach,
    });
    if (!located || isTestSilenced(agent.mode, located.testActivatedAt))
      return end("not_sent", "test_mode");
  } else {
    located = await channel.locateConversation({
      inbox,
      phone: p.phone,
      open: reach === "anyone",
      reach,
      forSend: true,
    });
    if (!located && reach === "existing_conversation")
      return end("not_sent", "no_conversation");
  }
  if (!located) return end("failed", "conversation_unavailable");
  const conv = located;
  if (!takesContent(content.kind, reach, conv.canReply))
    return end("not_sent", "reply_window_closed");
  // The thread the record goes to is the contact-inbox pairing's: a send with no pairing would reach
  // the customer and leave the agent with no record of it, so it does not go out.
  if (conv.contactInboxId === null)
    return end("not_sent", "pairing_unavailable");
  const contactInboxId = conv.contactInboxId;
  await scoped((db) =>
    db.proactiveDispatch.update({
      where: { id: p.dispatchId },
      data: {
        chatwootInstanceId: conv.chatwootInstanceId,
        chatwootConversationId: conv.chatwootConversationId,
        conversationId: conv.conversationDbId,
      },
    }),
  );

  const snapshot = sendSnapshot(
    def,
    await scoped((db) => readMirror(db, conv)),
    conv,
  );
  const graphThreadId = contactInboxThreadId(
    p.tenantId,
    conv.chatwootInstanceId,
    contactInboxId,
  );
  const owner: ThreadOwner = {
    tenantId: p.tenantId,
    instanceId: conv.chatwootInstanceId,
    contactInboxId,
    graphThreadId,
  };

  // The send and the record's queueing happen with the thread taken, the claim the reactive turn waits
  // for: a reply that arrives while the template is on its way waits for the record to be queued, and
  // the turn's drain then writes the record before the reply. A turn in flight finishes first, so the
  // template does not land in the middle of the agent's own reply. Bounded well inside the delivery's
  // claim: a turn still running then is a send that stands down.
  const wait = p.deps?.waitForTurn ?? waitForTurnToClear;
  const deadline = Math.min(
    (p.deps?.turnDeadline ?? turnWaitDeadline)(),
    Date.now() + PROACTIVE_TURN_WAIT_MAX_MS,
  );
  let hold: TurnHold | null = null;
  while (hold === null) {
    if (!(await wait(owner, base, deadline)))
      return end("not_sent", "turn_in_flight");
    const taken = await markTurnOwning(owner, base);
    if (!taken.heldBefore) {
      hold = taken;
      break;
    }
    await clearTurnOwning(owner, base, taken);
    if (Date.now() >= deadline) return end("not_sent", "turn_in_flight");
  }
  const held: TurnHold = hold;
  const progress: SendProgress = { posted: false, answer: null };
  const sendHeld = async (): Promise<DispatchStatus> => {
    if (p.signal?.aborted) return end("not_sent", "deadline");
    // Again after the wait for a turn, which can outlast what was left of the window.
    if (
      content.kind === "text" &&
      !takesContent("text", reach, await channel.canReply(conv))
    )
      return end("not_sent", "reply_window_closed");
    const timezone = await scoped(async (db) => {
      if (agent.businessHoursId === null) return DEFAULT_TIMEZONE;
      const bh = await db.businessHours.findUnique({
        where: { id: agent.businessHoursId },
        select: { timezone: true },
      });
      return bh?.timezone || DEFAULT_TIMEZONE;
    });

    // Right before the send, as the last await of `sendWithinProactiveLimit`: everything read before
    // the wait reads the same (who sends, on which inbox, in which conversation and thread, with which
    // definition), the test gate still holds on that conversation, and this run still owns the
    // dispatch. The ownership is a compare-and-set that also writes the send's id and the record it
    // will owe, so what the channel reports on the message finds its dispatch, and a send whose answer
    // is lost still has its record.
    const LOST = "lost";
    const sendId = proactiveSendId(p.dispatchId);
    let draft: PendingRecord | null = null;
    let lateReason: string | null = null;
    const lateRefusal = async (): Promise<string | null> => {
      if (p.signal?.aborted) return "deadline";
      const again = await readDefinition();
      if (!again) return "definition_deleted";
      const there = again.inbox;
      const answering = there
        ? await scoped((db) =>
            responderOf(db, {
              conversation: {
                tenantId: p.tenantId,
                instanceId: conv.chatwootInstanceId,
                conversationId: conv.chatwootConversationId,
              },
              payload: there.chatwootInboxId,
            }),
          )
        : undefined;
      const standing = standingRefusal(again.agent, answering?.agentId);
      if (standing) return standing;
      const mirror = await scoped((db) => readMirror(db, conv));
      const changed = snapshotChange(
        snapshot,
        sendSnapshot(again, mirror, conv),
      );
      if (changed) return changed;
      if (isTestSilenced(again.agent.mode, mirror?.testActivatedAt ?? null))
        return "test_mode";
      const sentAt = now();
      const answerUntil = new Date(
        sentAt.getTime() + def.answerWindowHours * 3_600_000,
      );
      draft = {
        instanceId: String(conv.chatwootInstanceId),
        conversationId: conv.chatwootConversationId,
        contactInboxId,
        graphThreadId,
        agentId: String(agent.id),
        compactionEnabled: readMemoryConfig(agent.settings).compaction.enabled,
        text: renderSendRecord({
          name: def.name,
          key: def.key,
          description: def.description,
          text: message.text,
          data: p.data,
          options: readProactiveOptions(def.options),
          answerUntil,
          timezone,
        }),
        sentAt: sentAt.toISOString(),
        answerUntil: answerUntil.toISOString(),
      };
      const owned = await scoped((db) =>
        db.proactiveDispatch.updateMany({
          where: { id: p.dispatchId, status: "sending" },
          data: { sendId, answerUntil, recordSecret: encryptJson(draft) },
        }),
      );
      return owned.count === 0 ? LOST : null;
    };
    const stillWanted = async (): Promise<boolean> => {
      lateReason = await lateRefusal();
      return lateReason === null;
    };

    let over: "breaker" | "limit" | null = null;
    let unsettled: unknown = null;
    let unanswered: { settled: SettledSend | null } | null = null;
    const verdict = await sendWithinProactiveLimit({
      tenantId: p.tenantId,
      instanceId: conv.chatwootInstanceId,
      chatwootConversationId: conv.chatwootConversationId,
      agentId: agent.id,
      limit: readLimitsConfig(agent.settings).maxProactivePerDay,
      source: "proactive-message",
      base,
      stillWanted,
      onOver: (reason) => {
        over = reason;
      },
      // A send that lost its answer is settled in here, with its reservation and the thread still held:
      // one that landed, or may have, counts against the limits, and a customer's reply waits for the
      // record.
      send: async () => {
        progress.posted = true;
        try {
          progress.answer = await message.send(conv, sendId);
        } catch (error) {
          const settle = () =>
            settleSending(
              base,
              p.tenantId,
              p.dispatchId,
              error,
              p.deps,
              progress,
            ).catch((err: unknown) => {
              logger.warn(
                { err, dispatchId: String(p.dispatchId) },
                "proactive message: a send that lost its answer could not be settled",
              );
              unsettled = err;
              return null;
            });
          // Twice, since only what is known in here gives the count back: a read or a write that failed
          // once must not count a message that the second one proves was never written.
          const settled = (await settle()) ?? (await settle());
          if (settled === null ? unwritten(error) : !settled.landed)
            throw error;
          logger.warn(
            { err: error, dispatchId: String(p.dispatchId) },
            "proactive message: the send got no answer and was settled without it",
          );
          unanswered = { settled };
        }
      },
    });
    if (verdict === "over")
      return end(
        "not_sent",
        over === "breaker" ? "proactive_breaker" : "proactive_limit",
      );
    if (verdict === "stood-down") {
      const reason = lateReason as string | null;
      if (reason === LOST) return currentStatus(base, p.tenantId, p.dispatchId);
      return end("not_sent", reason ?? "stood_down");
    }

    const lost = unanswered as {
      settled: SettledSend | null;
    } | null;
    if (lost !== null) {
      if (lost.settled === null) throw new LeftOwingError(unsettled);
      if (lost.settled.recordOwed)
        throw new LeftOwingError(lost.settled.recordOwed.error);
      return lost.settled.status;
    }
    // Only from `sending`: a report of the channel matched by the send id before this landed has already
    // moved the row. A write that fails here is tried again below.
    await markSent(
      base,
      p.tenantId,
      p.dispatchId,
      (progress.answer as SendProgress["answer"])?.messageId ?? null,
      draft as unknown as PendingRecord,
      ["sending"],
    );
    try {
      await armPendingRecord(base, p.tenantId, p.dispatchId, p.deps?.arm);
    } catch (err) {
      throw new LeftOwingError(err);
    }
    return currentStatus(base, p.tenantId, p.dispatchId);
  };
  try {
    return await sendHeld();
  } catch (err) {
    if (err instanceof LeftOwingError) throw err;
    logger.error(
      { err, dispatchId: String(p.dispatchId) },
      "proactive message: the dispatch failed",
    );
    // Before the thread is let go: a reply waiting for it has to find the record queued.
    try {
      return settledStatus(
        await settleSending(
          base,
          p.tenantId,
          p.dispatchId,
          err,
          p.deps,
          progress,
        ),
      );
    } catch (owed) {
      throw new LeftOwingError(owed);
    }
  } finally {
    // The dispatch has its end by now, or the error that leaves it to a later run: a release that fails
    // replaces neither, and the claim runs out on its own.
    await clearTurnOwning(owner, base, held).catch((err: unknown) => {
      logger.warn(
        { err, dispatchId: String(p.dispatchId) },
        "proactive message: the thread could not be released",
      );
    });
  }
}

async function currentStatus(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
): Promise<DispatchStatus> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.proactiveDispatch.findUnique({
      where: { id: dispatchId },
      select: { status: true },
    }),
  );
  return (row?.status ?? "failed") as DispatchStatus;
}

// Ends a dispatch that did not reach the customer, from `sending`, and tells the subscribers: the
// external system that fired it learns here what its fire-and-forget call came to. A row another path
// already ended is left as it is, and the answer is false. The record it would have owed goes with it, except where the send may
// still have landed (`keepRecord`).
async function finish(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
  status: "failed" | "not_sent",
  reason: string,
  opts?: { keepRecord?: boolean },
): Promise<boolean> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const moved = await db.proactiveDispatch.updateMany({
      where: { id: dispatchId, status: "sending" },
      data: {
        status,
        reason,
        // A window nobody can answer in would only hold the data back from the content retention.
        ...(opts?.keepRecord ? {} : { recordSecret: null, answerUntil: null }),
      },
    });
    if (moved.count === 0) return false;
    const row = await db.proactiveDispatch.findUniqueOrThrow({
      where: { id: dispatchId },
      select: { eventId: true, definitionKey: true },
    });
    await emitProactiveFailed(db, tenantId, {
      eventId: row.eventId,
      key: row.definitionKey,
      status,
      reason,
    });
    return true;
  });
}

async function emitProactiveFailed(
  db: ScopedDb,
  tenantId: bigint,
  d: { eventId: string; key: string; status: string; reason: string },
): Promise<void> {
  await emitOutbound(db, tenantId, "proactive_message.failed", {
    event_id: d.eventId,
    key: d.key,
    status: d.status,
    reason: publicFailureReason(d.reason),
  });
}

// What the channel said about a message it carried, when the message is a dispatch's template. True
// when it was one, so the caller does not treat the template as an agent reply (a failed reply is
// resent as text, which a template must never be). Statuses only move forward, and `failed` ends it.
// The message is matched by its send id, the name the dispatch gave it before the send, so a report
// that arrives before the send stored the message id finds its own dispatch and links the id there.
// Without one, by instance and message id. A report that is no failure proves the message landed: a
// dispatch whose send could not be confirmed is sent, and the record a dispatch owes is queued once its
// message id is known.
export async function observeProactiveDelivery(p: {
  tenantId: bigint;
  chatwootInstanceId: bigint;
  chatwootMessageId: number;
  // The `content_attributes` send id the message carries.
  sendId?: string | null;
  status: string | null;
  externalError: string | null;
  base?: PrismaClient;
  arm?: typeof armIngest;
}): Promise<boolean> {
  const base = p.base ?? basePrisma;
  const select = {
    id: true,
    status: true,
    reason: true,
    eventId: true,
    definitionKey: true,
    recordSecret: true,
  } as const;
  const matched = await runScopedOn(
    base,
    sysCtx(p.tenantId),
    async (db): Promise<{ id: bigint } | null> => {
      let row = null;
      if (p.sendId?.startsWith(PROACTIVE_SEND_ID_PREFIX)) {
        row = await db.proactiveDispatch.findUnique({
          where: { sendId: p.sendId },
          select,
        });
        if (row)
          await db.proactiveDispatch.updateMany({
            where: { id: row.id, chatwootMessageId: null },
            data: {
              chatwootInstanceId: p.chatwootInstanceId,
              chatwootMessageId: p.chatwootMessageId,
            },
          });
      }
      row ??= await db.proactiveDispatch.findFirst({
        where: {
          chatwootInstanceId: p.chatwootInstanceId,
          chatwootMessageId: p.chatwootMessageId,
        },
        select,
      });
      if (!row) return null;
      const failed = p.externalError !== null || p.status === "failed";
      const unconfirmed = { status: "failed", reason: "send_unconfirmed" };
      if (failed) {
        const reason = clipText(p.externalError ?? "failed", 500);
        // By what the row is at the write, not at the read above: the send may be ending meanwhile. An
        // unconfirmed one already told the subscribers it failed.
        const end = (from: Prisma.ProactiveDispatchWhereInput) =>
          db.proactiveDispatch.updateMany({
            where: { id: row.id, ...from },
            data: {
              status: "failed",
              reason,
              recordSecret: null,
              answerUntil: null,
            },
          });
        const moved = await end({
          status: { in: ["sending", ...SENT_STATUSES] },
        });
        if (moved.count > 0)
          await emitProactiveFailed(db, p.tenantId, {
            eventId: row.eventId,
            key: row.definitionKey,
            status: "failed",
            reason,
          });
        else await end(unconfirmed);
        if (moved.count > 0) await armRefusedRecord(db, row.id, p.arm);
        return row;
      }
      // The report proves the message landed, whether its send is still waiting for an answer or ended
      // without one.
      if (row.recordSecret !== null) {
        const draft = decryptJson<PendingRecord>(row.recordSecret);
        await db.proactiveDispatch.updateMany({
          where: { id: row.id, OR: [{ status: "sending" }, unconfirmed] },
          data: {
            status: "sent",
            reason: null,
            sentAt: new Date(draft.sentAt),
            answerUntil: new Date(draft.answerUntil),
          },
        });
      }
      const next = p.status === null ? undefined : DELIVERY_ORDER[p.status];
      if (next !== undefined) {
        // One compare-and-set over every status this one outranks, so two reports read at the same
        // `sent` cannot leave the lower one standing: the higher one still finds the row below it.
        const lower = Object.entries(DELIVERY_ORDER)
          .filter(([, rank]) => rank < next)
          .map(([status]) => status);
        await db.proactiveDispatch.updateMany({
          where: { id: row.id, status: { in: lower } },
          data: { status: p.status as string },
        });
      }
      return row;
    },
  );
  if (!matched) return false;
  await armPendingRecord(base, p.tenantId, matched.id, p.arm).catch((err) => {
    logger.warn(
      { err, dispatchId: String(matched.id) },
      "proactive message: the send record could not be queued on the channel's report; a later report queues it again",
    );
  });
  return true;
}
