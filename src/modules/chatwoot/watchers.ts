import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";

// Shared by the live delivery (./webhook.ts) and the human-reply recovery (./recover-human-reply.ts),
// which both arm the one contact-inbox thread's ingest job on a watcher's behalf. One list, so the
// two paths cannot file the same message under different owners.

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

// The switched-on watchers of an inbox, Chatwoot-confirmed and with a bot on the inbox's instance (a
// watcher whose bot is gone receives nothing), in the order they were attached: every
// route reads the same list, so the first one is the same memory owner on all of them, and the same
// agent that reads the media (`mediaReaderFor`). Null when unreadable; callers
// then keep the route's own agent, as a lone watcher does.
export async function inboxWatchers(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
): Promise<InboxWatcher[] | null> {
  try {
    const rows = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const inbox = await db.inbox.findUnique({
        where: { id: inboxId },
        select: { chatwootInstanceId: true },
      });
      if (inbox === null) return [];
      return db.inboxObserver.findMany({
        where: {
          inboxId,
          attachedAt: { not: null },
          agent: {
            enabled: true,
            chatwootBots: {
              some: { chatwootInstanceId: inbox.chatwootInstanceId },
            },
          },
        },
        select: {
          agentId: true,
          attachedAt: true,
          agent: { select: { settings: true } },
        },
        orderBy: { id: "asc" },
      });
    });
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

// Whose memory a watcher's route files the shared thread's append under: the first of the inbox's
// watchers, the same answer on every route, so delivery or recovery order cannot change who
// summarises the attendance. Only when the route is among them: a route the list does not name (its
// row taken back since, or unreadable) keeps its own agent, as a lone watcher does.
export function watcherMemoryOwner<
  R extends { agentId: bigint; settings: unknown },
>(
  watchers: { agentId: bigint; settings: unknown }[] | null,
  route: R,
): { agentId: bigint; settings: unknown } {
  const first = watchers?.[0];
  return first && watchers?.some((w) => w.agentId === route.agentId)
    ? first
    : route;
}
