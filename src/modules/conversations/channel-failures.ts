import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type {
  ChannelFailureAction,
  ChannelFailureClass,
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
    if (typeof messageId !== "number" || !Number.isSafeInteger(messageId))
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
      at: r.createdAt.toISOString(),
    });
  }
  return out;
}

export async function getConversationChannelFailures(
  ctx: TenantContext,
  conversationId: bigint,
  base: PrismaClient = basePrisma,
): Promise<ConversationChannelFailure[]> {
  const tenantId = ctx.tenantId as bigint;
  const rows = await runScopedOn(base, ctx, (db) =>
    db.executionLog.findMany({
      where: {
        tenantId,
        conversationId,
        source: "inbox",
        stage: "channel_error",
      },
      orderBy: { id: "desc" },
      take: CHANNEL_FAILURE_CAP,
      select: { detail: true, createdAt: true },
    }),
  );
  return channelFailuresFromRows(rows);
}
