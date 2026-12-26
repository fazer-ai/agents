import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { withEntityLock } from "@/lib/locks";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { Schedule } from "@/modules/business-hours/hours";
import {
  type OutOfHoursFate,
  outOfHoursNote,
  outOfHoursNoticeDue,
} from "./away";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Records that this agent's closed schedule settled the message (`FATE_SETTLES_MESSAGE`). Forward only,
// since two deliveries of one conversation run at once.
export async function markSettledByHours(
  p: { tenantId: bigint; conversationRowId: bigint },
  settled: { messageId: number; agentId: bigint },
  base: PrismaClient,
): Promise<void> {
  await runScopedOn(base, sysCtx(p.tenantId), (db) =>
    db.conversation.updateMany({
      where: {
        id: p.conversationRowId,
        OR: [
          { outOfHoursMessageId: null },
          { outOfHoursMessageId: { lt: settled.messageId } },
        ],
      },
      data: {
        outOfHoursMessageId: settled.messageId,
        outOfHoursAgentId: settled.agentId,
      },
    }),
  );
}

// The operator's out-of-hours note, once per closed period (`outOfHoursNoticeDue`). Claimed before it
// is posted, since two messages of one burst are handled at once and each would post its own, and given
// back when Chatwoot refuses it, so the next message says it. A stamp that cannot be read or written
// posts the note: twice is better than never.
export async function postOutOfHoursNotice(p: {
  tenantId: bigint;
  conversationRowId: bigint;
  hours: Schedule;
  now: Date;
  fate: OutOfHoursFate;
  // Whether the note left.
  post: (text: string) => Promise<boolean>;
  base: PrismaClient;
}): Promise<void> {
  const mine = { outOfHoursNoticeSentAt: p.now, outOfHoursNoticeFate: p.fate };
  let previous: typeof mine | null = null;
  try {
    const claimed = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
      withEntityLock(
        db,
        `out-of-hours-notice:${p.conversationRowId}`,
        async () => {
          const row = await db.conversation.findUnique({
            where: { id: p.conversationRowId },
            select: {
              outOfHoursNoticeSentAt: true,
              outOfHoursNoticeFate: true,
            },
          });
          const last = {
            sentAt: row?.outOfHoursNoticeSentAt ?? null,
            fate: row?.outOfHoursNoticeFate ?? null,
          };
          if (!outOfHoursNoticeDue(p.hours, p.now, last, p.fate)) return null;
          await db.conversation.updateMany({
            where: { id: p.conversationRowId },
            data: mine,
          });
          return {
            outOfHoursNoticeSentAt: last.sentAt,
            outOfHoursNoticeFate: last.fate,
          };
        },
      ),
    );
    if (claimed === null) return;
    previous = claimed as typeof mine;
  } catch (err) {
    logger.warn(
      { err, conversationId: String(p.conversationRowId) },
      "availability: could not claim the out-of-hours note; posting it anyway",
    );
  }
  if ((await p.post(outOfHoursNote(p.fate))) || previous === null) return;
  const back = previous;
  await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.conversation.updateMany({
      where: { id: p.conversationRowId, ...mine },
      data: back,
    }),
  ).catch((err: unknown) => {
    logger.warn(
      { err, conversationId: String(p.conversationRowId) },
      "availability: could not give back the claim of an out-of-hours note that did not leave",
    );
  });
}
