import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { armIngest } from "@/graph/ingest-job";
import { turnWaitDeadline, waitForTurnToClear } from "@/graph/thread-claim";
import { DEFAULT_TIMEZONE } from "@/graph/time";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { readLimitsConfig } from "@/modules/agents/limits";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { readMemoryConfig } from "@/modules/memory/settings";
import { sendWithinProactiveLimit } from "@/modules/proactive-limit/service";
import { emitOutbound } from "@/modules/webhooks/outbound/service";
import type {
  LocatedConversation,
  ProactiveChannel,
  ProactiveInbox,
} from "./channel";
import { chatwootProactiveChannel } from "./chatwoot-channel";
import {
  missingDataFields,
  normalizePhone,
  readProactiveOptions,
  readProactiveTemplate,
} from "./definition";
import { renderSendRecord } from "./record";
import { buildProactivePayload, proactiveTemplateProblem } from "./template";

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
    reason: r.reason,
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
            inbox: { select: { channelType: true, provider: true } },
          },
        }),
      )
    : null;
  const template = definition
    ? readProactiveTemplate(definition.template)
    : null;

  // The refusals, in the order a sender fixes them: which message, where it goes, to whom, with what.
  let refusal: string | null = null;
  if (!definition) refusal = "unknown_key";
  else if (
    !template ||
    !definition.inbox ||
    !(
      definition.inbox.channelType === "Channel::Whatsapp" &&
      definition.inbox.provider === "whatsapp_cloud"
    )
  )
    refusal = "unsupported_inbox";
  else if (phone === null) refusal = "invalid_phone";
  else if (dataRaw === null) refusal = "invalid_data";
  else {
    const missing = missingDataFields(template, dataRaw);
    if (missing.length > 0) refusal = `missing_field: ${missing.join(", ")}`;
  }

  const row = await createDispatch(base, p, {
    eventId,
    definitionId: definition?.id ?? null,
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

type DispatchRow = NonNullable<
  Awaited<ReturnType<PrismaClient["proactiveDispatch"]["findUnique"]>>
>;

async function createDispatch(
  base: PrismaClient,
  p: { tenantId: bigint; integrationInstanceId: bigint },
  d: {
    eventId: string;
    definitionId: bigint | null;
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

// The inbound row the receptor dispatches, keyed by the event so a replay finds the same one. The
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
): Promise<bigint> {
  const delivery = await p.persistDelivery({
    externalId: eventId,
    dedupeKey: `proactive:${eventId}`,
    payload: {
      kind: PROACTIVE_MESSAGE_KIND,
      dispatchId: String(dispatchId),
      phone,
      data,
    },
  });
  await runScopedOn(base, sysCtx(p.tenantId), (db) =>
    db.proactiveDispatch.updateMany({
      where: { id: dispatchId, inboundDeliveryId: null },
      data: { inboundDeliveryId: delivery.id },
    }),
  );
  return delivery.id;
}

// A replay of an event already recorded: the same answer, and nothing sent again. A dispatch that was
// accepted and lost its inbound row (a crash between the two writes) gets it now, from the replay's
// own body, which is the same event.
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
  let deliveryId = row.inboundDeliveryId;
  if (row.status === "queued" && deliveryId === null && phone !== null)
    deliveryId = await queueDelivery(
      p.base ?? basePrisma,
      p,
      row.id,
      row.eventId,
      phone,
      data,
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
  // When to stop waiting for a turn in flight. Defaults to the nudge's own wait.
  turnDeadline?: () => number;
  waitForTurn?: typeof waitForTurnToClear;
  arm?: typeof armIngest;
}

// The send after the ack, run by the receptor's dispatch of the inbound row. At most once: the row
// moves from `queued` to `sending` before anything reaches the channel, and a run that finds it
// `sending` (an earlier run that died mid-way, picked up again by the sweep) ends it `failed` rather
// than risk a second template on the customer's phone. Never throws: every way out is a status.
export async function runProactiveDispatch(p: {
  tenantId: bigint;
  dispatchId: bigint;
  phone: string;
  data: Record<string, unknown>;
  base?: PrismaClient;
  deps?: ProactiveDispatchDeps;
}): Promise<DispatchStatus> {
  const base = p.base ?? basePrisma;
  const now = p.deps?.now ?? (() => new Date());
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, sysCtx(p.tenantId), fn);

  const claimed = await scoped((db) =>
    db.proactiveDispatch.updateMany({
      where: { id: p.dispatchId, status: "queued" },
      data: { status: "sending" },
    }),
  );
  if (claimed.count === 0) {
    const row = await scoped((db) =>
      db.proactiveDispatch.findUnique({
        where: { id: p.dispatchId },
        select: { status: true },
      }),
    );
    if (row?.status === "sending") {
      await finish(base, p.tenantId, p.dispatchId, "failed", "interrupted");
      return "failed";
    }
    return (row?.status ?? "failed") as DispatchStatus;
  }

  try {
    return await dispatchClaimed(p, base, now);
  } catch (err) {
    logger.error(
      { err, dispatchId: String(p.dispatchId) },
      "proactive message: the dispatch failed",
    );
    await finish(
      base,
      p.tenantId,
      p.dispatchId,
      "failed",
      clipText(
        `channel_error: ${err instanceof Error ? err.message : String(err)}`,
        500,
      ),
    );
    return "failed";
  }
}

async function dispatchClaimed(
  p: {
    tenantId: bigint;
    dispatchId: bigint;
    phone: string;
    data: Record<string, unknown>;
    deps?: ProactiveDispatchDeps;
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

  const row = await scoped((db) =>
    db.proactiveDispatch.findUniqueOrThrow({
      where: { id: p.dispatchId },
      select: {
        definition: {
          select: {
            name: true,
            key: true,
            description: true,
            template: true,
            options: true,
            answerWindowHours: true,
            agent: {
              select: {
                id: true,
                enabled: true,
                mode: true,
                settings: true,
                businessHoursId: true,
              },
            },
            inbox: {
              select: {
                id: true,
                chatwootInstanceId: true,
                chatwootInboxId: true,
                channelType: true,
                provider: true,
              },
            },
          },
        },
      },
    }),
  );
  const def = row.definition;
  if (!def) return end("not_sent", "definition_deleted");
  const agent = def.agent;
  if (!agent.enabled) return end("not_sent", "agent_disabled");
  const template = readProactiveTemplate(def.template);
  const inbox: ProactiveInbox | null = def.inbox;
  const channel =
    p.deps?.channel?.({ tenantId: p.tenantId, agentId: agent.id }) ??
    chatwootProactiveChannel({
      tenantId: p.tenantId,
      agentId: agent.id,
      deps: { base },
    });
  if (!template || !inbox || !channel.supportsTemplates(inbox))
    return end("failed", "unsupported_inbox");

  const defs = await channel.templates(inbox);
  const problem = proactiveTemplateProblem(template, defs);
  if (problem) return end("failed", `template_unusable: ${problem.message}`);
  const payload = buildProactivePayload(template, p.data, defs);
  if (!payload)
    return end(
      "failed",
      `missing_field: ${missingDataFields(template, p.data).join(", ")}`,
    );

  // The test gate, before anything is created: a test agent reaches only a conversation where the
  // test was switched on, so a contact or a conversation it would have to open is outside the gate.
  let located: LocatedConversation | null;
  if (agent.mode === "test") {
    located = await channel.locateConversation({
      inbox,
      phone: p.phone,
      open: false,
    });
    if (!located || isTestSilenced(agent.mode, located.testActivatedAt))
      return end("not_sent", "test_mode");
    located = await channel.locateConversation({
      inbox,
      phone: p.phone,
      open: true,
    });
  } else {
    located = await channel.locateConversation({
      inbox,
      phone: p.phone,
      open: true,
    });
  }
  if (!located) return end("failed", "conversation_unavailable");
  const conv = located;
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

  const graphThreadId =
    conv.contactInboxId === null
      ? null
      : contactInboxThreadId(
          p.tenantId,
          conv.chatwootInstanceId,
          conv.contactInboxId,
        );
  // A turn in flight on the thread finishes first, so the template does not land in the middle of
  // the agent's own reply, and the record is written after the turn saved.
  if (graphThreadId !== null && conv.contactInboxId !== null) {
    const wait = p.deps?.waitForTurn ?? waitForTurnToClear;
    await wait(
      {
        tenantId: p.tenantId,
        instanceId: conv.chatwootInstanceId,
        contactInboxId: conv.contactInboxId,
        graphThreadId,
      },
      base,
      (p.deps?.turnDeadline ?? turnWaitDeadline)(),
    );
  }

  let over: "breaker" | "limit" | null = null;
  let messageId: number | null = null;
  const sentAt = { at: now() };
  const verdict = await sendWithinProactiveLimit({
    tenantId: p.tenantId,
    instanceId: conv.chatwootInstanceId,
    chatwootConversationId: conv.chatwootConversationId,
    agentId: agent.id,
    limit: readLimitsConfig(agent.settings).maxProactivePerDay,
    source: "proactive-message",
    base,
    onOver: (reason) => {
      over = reason;
    },
    send: async () => {
      sentAt.at = now();
      const sent = await channel.sendTemplate(conv, payload);
      messageId = sent.messageId;
    },
  });
  if (verdict === "over")
    return end(
      "not_sent",
      over === "breaker" ? "proactive_breaker" : "proactive_limit",
    );
  if (verdict === "stood-down") return end("not_sent", "stood_down");

  const answerUntil = new Date(
    sentAt.at.getTime() + def.answerWindowHours * 3_600_000,
  );
  // NOTE: only from `sending`: a channel failure reported for this message before this write landed
  // has already ended the row, and it stays ended.
  await scoped((db) =>
    db.proactiveDispatch.updateMany({
      where: { id: p.dispatchId, status: "sending" },
      data: {
        status: "sent",
        chatwootMessageId: messageId,
        sentAt: sentAt.at,
        answerUntil,
      },
    }),
  );

  if (
    graphThreadId === null ||
    conv.contactInboxId === null ||
    messageId === null
  ) {
    logger.warn(
      { dispatchId: String(p.dispatchId) },
      "proactive message: sent, but the conversation's pairing or the message id is unknown, so the agent's history has no record of it",
    );
    return "sent";
  }
  const timezone = await scoped(async (db) => {
    if (agent.businessHoursId === null) return DEFAULT_TIMEZONE;
    const bh = await db.businessHours.findUnique({
      where: { id: agent.businessHoursId },
      select: { timezone: true },
    });
    return bh?.timezone || DEFAULT_TIMEZONE;
  });
  const arm = p.deps?.arm ?? armIngest;
  await arm({
    tenantId: p.tenantId,
    instanceId: conv.chatwootInstanceId,
    conversationId: conv.chatwootConversationId,
    contactInboxId: conv.contactInboxId,
    graphThreadId,
    messageId,
    role: "proactive_record",
    record: { dispatchId: String(p.dispatchId), answerUntil },
    text: renderSendRecord({
      name: def.name,
      key: def.key,
      description: def.description,
      text: payload.content,
      data: p.data,
      options: readProactiveOptions(def.options),
      answerUntil,
      timezone,
    }),
    sentAt: sentAt.at,
    agentId: agent.id,
    compactionEnabled: readMemoryConfig(agent.settings).compaction.enabled,
    base,
  });
  return "sent";
}

// Ends a dispatch that did not reach the customer, and tells the subscribers: the external system
// that fired it learns here what its fire-and-forget call came to.
async function finish(
  base: PrismaClient,
  tenantId: bigint,
  dispatchId: bigint,
  status: "failed" | "not_sent",
  reason: string,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const row = await db.proactiveDispatch.update({
      where: { id: dispatchId },
      data: { status, reason },
      select: { eventId: true, definitionKey: true },
    });
    await emitProactiveFailed(db, tenantId, {
      eventId: row.eventId,
      key: row.definitionKey,
      status,
      reason,
    });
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
    reason: d.reason,
  });
}

// What the channel said about a message it carried, when the message is a dispatch's template. True
// when it was one, so the caller does not treat the template as an agent reply (a failed reply is
// resent as text, which a template must never be). Statuses only move forward, and `failed` ends it.
export async function observeProactiveDelivery(p: {
  tenantId: bigint;
  chatwootInstanceId: bigint;
  chatwootMessageId: number;
  status: string | null;
  externalError: string | null;
  base?: PrismaClient;
}): Promise<boolean> {
  const base = p.base ?? basePrisma;
  return runScopedOn(base, sysCtx(p.tenantId), async (db) => {
    const row = await db.proactiveDispatch.findFirst({
      where: {
        chatwootInstanceId: p.chatwootInstanceId,
        chatwootMessageId: p.chatwootMessageId,
      },
      select: {
        id: true,
        status: true,
        eventId: true,
        definitionKey: true,
      },
    });
    if (!row) return false;
    const failed = p.externalError !== null || p.status === "failed";
    if (failed) {
      if (row.status === "failed") return true;
      const reason = clipText(p.externalError ?? "failed", 500);
      const moved = await db.proactiveDispatch.updateMany({
        where: { id: row.id, status: { not: "failed" } },
        data: { status: "failed", reason },
      });
      if (moved.count > 0)
        await emitProactiveFailed(db, p.tenantId, {
          eventId: row.eventId,
          key: row.definitionKey,
          status: "failed",
          reason,
        });
      return true;
    }
    const next = p.status === null ? undefined : DELIVERY_ORDER[p.status];
    const current = DELIVERY_ORDER[row.status];
    if (next !== undefined && current !== undefined && next > current)
      await db.proactiveDispatch.updateMany({
        where: { id: row.id, status: row.status },
        data: { status: p.status as string },
      });
    return true;
  });
}
