import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";

// The inbox's watchers as the live delivery reads them (./webhook.ts): a watcher leaving the append to
// the message's keeper finds the keeper's attach here.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type InboxWatcher = {
  agentId: bigint;
  settings: unknown;
  // When the binding was confirmed, which `responderCoversMessage` dates a message against: a watcher
  // attached after Chatwoot emitted the event never received it.
  attachedAt: Date | null;
};

// The switched-on watchers of an inbox, Chatwoot-confirmed, in the order they were attached
// (`InboxObserver.id`), the order the keeper is elected in (./media-reader.ts). Null when unreadable.
export async function inboxWatchers(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
): Promise<InboxWatcher[] | null> {
  try {
    const rows = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.inboxObserver.findMany({
        where: { inboxId, attachedAt: { not: null }, agent: { enabled: true } },
        select: {
          agentId: true,
          attachedAt: true,
          agent: { select: { settings: true } },
        },
        orderBy: { id: "asc" },
      }),
    );
    return rows.map((r) => ({
      agentId: r.agentId,
      settings: r.agent.settings,
      attachedAt: r.attachedAt,
    }));
  } catch (err) {
    logger.warn(
      "chatwoot: could not read the inbox's watchers (inbox row=%s): %s",
      String(inboxId),
      errMsg(err),
    );
    return null;
  }
}
