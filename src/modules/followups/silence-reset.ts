import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { HumanReplyRoute } from "@/modules/chatwoot/normalize";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";

// The other half of the follow-up's silence reset: a person answering the customer is our side
// speaking, whoever holds the conversation (takeover off, or a person answering without taking it).
// The first half, the conversation coming into the bot's hands, is the trigger
// `conversations_silence_reset_on_bot_hold`. A message the engine wrote names itself (`sendId`, or
// the platform's mark on an admin-token send) and is never a person: a follow-up step that moved
// this would restart its own ladder.
export function personReplyInstant(
  n: NormalizedChatwootEvent,
  route: HumanReplyRoute | null,
): Date | null {
  if (route === null || !n.message) return null;
  if (n.message.platformSent === true) return null;
  if ((n.message.sendId ?? null) !== null) return null;
  return (
    n.message.createdAt ??
    (n.lastActivityAt != null ? new Date(n.lastActivityAt * 1000) : new Date())
  );
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN", actorType: "system" };
}

// Forward only: a redelivery, or the other route's delivery of the same message, writes nothing new.
export async function stampSilenceReset(
  base: PrismaClient,
  tenantId: bigint,
  conversationRowId: bigint,
  at: Date,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.$executeRaw(Prisma.sql`
      UPDATE conversations
         SET silence_reset_at = ${at}
       WHERE id = ${conversationRowId}
         AND tenant_id = ${tenantId}
         AND (silence_reset_at IS NULL OR silence_reset_at < ${at})`),
  );
}
