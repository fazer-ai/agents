import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  type ChannelFailureAction,
  type ChannelFailureClass,
  mediaFallbackDedupeKey,
} from "@/modules/chatwoot/channel-failure";

// What the agents did about each reply of a conversation the channel refused after Chatwoot took it,
// from the `channel_error` line `handleChannelFailure` writes for that message (docs/chatwoot.md).
// The console joins it to the refused bubble by `messageId`; the refusal itself (Chatwoot's `failed`
// status and the channel's reason) comes with the live thread, so a message with no line here (a
// person's, or one older than the cap) still shows as refused, without the action.

export interface ConversationChannelFailure {
  // The Chatwoot id of the refused message.
  messageId: number;
  code: string | null;
  class: ChannelFailureClass;
  action: ChannelFailureAction;
  // For a `resend` or `text_fallback`: whether the job that sends it is still waiting to run
  // (`pending`, queued or claimed, the states the scheduler still works) or not (`ended`: it ran,
  // which it does both after sending and after standing down). null for every other action, and
  // when the job is no longer there to ask.
  resend: "pending" | "ended" | null;
  at: string;
}

// Refusals are rare; this is the newest few a page of the thread can show, not a history.
export const CHANNEL_FAILURE_CAP = 50;

const CLASSES: ReadonlySet<string> = new Set<ChannelFailureClass>([
  "media",
  "delivery",
  "account",
  "rate_limit",
  "unknown",
]);
const ACTIONS: ReadonlySet<string> = new Set<ChannelFailureAction>([
  "text_fallback",
  "resend",
  "not_resent",
  "no_text",
  "none",
]);

// One entry per message, from rows newest first: a webhook Chatwoot redelivers writes the line again,
// and the newest says what stands. A line whose detail is not one this build writes is skipped, so a
// screen never renders a value it has no words for.
export function channelFailuresFromRows(
  rows: Array<{ detail: unknown; createdAt: Date }>,
): ConversationChannelFailure[] {
  const seen = new Set<number>();
  const out: ConversationChannelFailure[] = [];
  for (const r of rows) {
    const d = (r.detail ?? null) as Record<string, unknown> | null;
    const messageId = d?.messageId;
    if (
      typeof messageId !== "number" ||
      !Number.isSafeInteger(messageId) ||
      messageId < 1
    )
      continue;
    if (seen.has(messageId)) continue;
    if (typeof d?.class !== "string" || !CLASSES.has(d.class)) continue;
    if (typeof d?.action !== "string" || !ACTIONS.has(d.action)) continue;
    seen.add(messageId);
    out.push({
      messageId,
      code: typeof d.code === "string" ? d.code : null,
      class: d.class as ChannelFailureClass,
      action: d.action as ChannelFailureAction,
      resend: null,
      at: r.createdAt.toISOString(),
    });
  }
  return out;
}

export async function getConversationChannelFailures(
  ctx: TenantContext,
  conversationId: bigint,
  instanceId: bigint,
  base: PrismaClient = basePrisma,
): Promise<ConversationChannelFailure[]> {
  const tenantId = ctx.tenantId as bigint;
  return runScopedOn(base, ctx, async (db) => {
    // The newest line this build can read per message, capped after that: a webhook Chatwoot
    // redelivers writes the line again, and capping the raw rows would let the repeats push a refused
    // message out of the list. An unreadable line (an id that is not a safe positive integer, a class
    // or an action this build does not write) neither hides an older one nor takes a slot.
    const rows = await db.$queryRaw<
      Array<{ detail: unknown; createdAt: Date }>
    >`
      SELECT "detail", "createdAt" FROM (
        SELECT DISTINCT ON ("detail"->>'messageId') "detail", "created_at" AS "createdAt", "id"
        FROM "execution_logs"
        WHERE "tenant_id" = ${tenantId} AND "conversation_id" = ${conversationId}
          AND "source" = 'inbox' AND "stage" = 'channel_error'
          AND jsonb_typeof("detail"->'messageId') = 'number'
          AND ("detail"->>'messageId') ~ '^[1-9][0-9]{0,15}$'
          AND ("detail"->>'messageId')::numeric <= 9007199254740991
          AND "detail"->>'class' = ANY(${[...CLASSES]})
          AND "detail"->>'action' = ANY(${[...ACTIONS]})
        ORDER BY "detail"->>'messageId', "id" DESC
      ) newest
      ORDER BY "id" DESC
      LIMIT ${CHANNEL_FAILURE_CAP}`;
    const failures = channelFailuresFromRows(rows);
    const resends = failures.filter(
      (f) => f.action === "resend" || f.action === "text_fallback",
    );
    if (resends.length === 0) return failures;
    const jobs = await db.schedulerJob.findMany({
      where: {
        kind: "MEDIA_TEXT_FALLBACK",
        dedupeKey: {
          in: resends.map((f) =>
            mediaFallbackDedupeKey(instanceId, f.messageId),
          ),
        },
      },
      select: { dedupeKey: true, status: true },
    });
    const statusOf = new Map(jobs.map((j) => [j.dedupeKey, j.status]));
    return failures.map((f) => {
      const status = statusOf.get(
        mediaFallbackDedupeKey(instanceId, f.messageId),
      );
      if (status === undefined) return f;
      return {
        ...f,
        resend:
          status === "PENDING" || status === "CLAIMED" ? "pending" : "ended",
      };
    });
  });
}
