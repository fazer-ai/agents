import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { parseThreadId } from "@/graph/nudge";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  calendarPathOf,
  type GoogleCalendarPath,
  LEGACY_CALENDAR_TYPE,
  MCP_CALENDAR_TYPE,
} from "@/modules/integrations/google-calendar-paths";

const sysCtx = (tenantId: bigint): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

// Which Google Calendar integration the agent answering this conversation uses now, or null when it
// has none enabled. A reminder armed and a record written before a switch follow the integration in
// use, so the switch leaves nothing behind on the other one. An agent never holds both
// (assertOneCalendarPath); if it somehow does, neither is said to be the one in use.
export async function calendarPathInUse(
  tenantId: bigint,
  threadId: string,
  base: PrismaClient = basePrisma,
): Promise<GoogleCalendarPath | null> {
  const parsed = parseThreadId(threadId);
  if (!parsed || parsed.tenantId !== tenantId) return null;
  const types = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findFirst({
      where: {
        tenantId,
        chatwootInstanceId: parsed.instanceId,
        chatwootConversationId: parsed.conversationId,
      },
      select: { inbox: { select: { agentId: true } } },
    });
    const agentId = conv?.inbox?.agentId;
    if (!agentId) return [];
    const grants = await db.agentToolSelection.findMany({
      where: {
        agentId,
        integrationInstance: {
          enabled: true,
          catalogType: { in: [LEGACY_CALENDAR_TYPE, MCP_CALENDAR_TYPE] },
        },
      },
      select: { integrationInstance: { select: { catalogType: true } } },
    });
    return grants.flatMap((g) => g.integrationInstance?.catalogType ?? []);
  });
  const paths = new Set(types.map(calendarPathOf));
  return paths.size === 1 ? ([...paths][0] ?? null) : null;
}
