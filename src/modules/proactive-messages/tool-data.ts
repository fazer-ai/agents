import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import {
  carriedProactiveFields,
  type ProactiveDataReader,
} from "@/modules/tool-definitions/proactive-placeholder";
import { SENT_STATUSES } from "./definition";

// Which proactive message a tool the agent calls reads its `{{proactive.<field>}}` from
// (docs/proactive-messages.md): the latest one of the conversation that reached the channel, is still
// inside its answer window and carries every field the tool uses. A later message without them does not
// take the place of an earlier one that has them. Asked on each call, so a message whose window closed
// or whose data the retention cleared since the turn began no longer answers.
export function proactiveDataReader(p: {
  base: PrismaClient;
  tenantId: bigint;
  chatwootInstanceId: bigint;
  chatwootConversationId: number;
  now?: () => Date;
}): ProactiveDataReader {
  return (fields) =>
    runScopedOn(
      p.base,
      { tenantId: p.tenantId, userId: null, role: "TENANT_ADMIN" },
      async (db) => {
        const sent = await db.proactiveDispatch.findMany({
          where: {
            chatwootInstanceId: p.chatwootInstanceId,
            chatwootConversationId: p.chatwootConversationId,
            status: { in: SENT_STATUSES },
            sentAt: { not: null },
            answerUntil: { gte: (p.now ?? (() => new Date()))() },
            inboundDeliveryId: { not: null },
          },
          orderBy: [{ sentAt: "desc" }, { id: "desc" }],
          select: { inboundDeliveryId: true },
        });
        // One payload at a time: the latest message almost always answers.
        for (const { inboundDeliveryId } of sent) {
          const delivery = await db.inboundDelivery.findUnique({
            where: { id: inboundDeliveryId as bigint },
            select: { payload: true },
          });
          const data = plainObject(plainObject(delivery?.payload).data);
          const carried = carriedProactiveFields(data, fields);
          if (carried) return carried;
        }
        return null;
      },
    );
}

function plainObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}
