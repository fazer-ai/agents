import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { ingestsContinuously } from "@/modules/agents/mode";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";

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

// The switched-on watchers of an inbox, Chatwoot-confirmed, in the order they were attached
// (`InboxObserver.id`), the order the media reader is elected in (./media-reader.ts): every route
// reads the same list, so the first one is the same memory owner on all of them, and it is the
// watcher that reads the message's media. Null when unreadable; callers then keep the route's own
// agent, as a lone watcher does.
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

// Whose memory a watcher's route files the shared thread's append under: the first of the inbox's
// watchers, the same answer on every route, so delivery or recovery order cannot change who
// summarises the attendance, and the one that read the media is the one that remembers it. Only when the route is among them: a route the list does not name (its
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

// Whether an agent's own route folds in the messages no turn of it answers: one ingesting
// continuously (production, monitoring), or a test agent inside a conversation /teste activated (its
// own stamp or its redirect episode's), where it answers and reads the media, so it keeps the memory
// too. `enabled` is asked beside this, never inside. A conversation the mirror does not know yet, or
// an activation that cannot be read, answers false: the watchers beside it then append, which can
// cost a duplicate line, never the message.
export async function remembersUnanswered(
  tenantId: bigint,
  instanceId: bigint,
  chatwootConversationId: number | null,
  agent: { mode: string; settings: unknown },
  base: PrismaClient,
): Promise<boolean> {
  if (ingestsContinuously(agent.mode)) return true;
  if (agent.mode !== "test" || chatwootConversationId === null) return false;
  try {
    return await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const conv = await db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId,
          },
        },
        select: {
          testActivatedAt: true,
          contactId: true,
          inbox: { select: { chatwootInboxId: true } },
        },
      });
      if (conv === null) return false;
      if (conv.testActivatedAt !== null) return true;
      return (
        (await episodeTestActivatedAt({
          tenantId,
          instanceId,
          cfg: readChannelRedirectConfig(agent.settings),
          agentMode: agent.mode,
          conv: {
            testActivatedAt: null,
            contactId: conv.contactId,
            chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
          },
          base,
          scoped: db,
        })) !== null
      );
    });
  } catch (err) {
    logger.warn(
      "chatwoot: could not read whether /teste activated the conversation (conv=%s): %s; the watchers beside it keep the memory",
      String(chatwootConversationId),
      errMsg(err),
    );
    return false;
  }
}
