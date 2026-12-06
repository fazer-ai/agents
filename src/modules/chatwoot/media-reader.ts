import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";

// WHO READS A MESSAGE'S MEDIA, and pays for it (docs/stt.md, "Who reads a message's media"). The
// reading belongs to the message, not to the agent that consumes it: a voice note or a file is read
// once, with this agent's speech-to-text and vision settings, and every consumer of the conversation
// (memory, the monitoring transcript, occurrence analysis) uses that one reading. The agent is the
// one that answers the inbox (switched on, in production, or in test where the caller says it answers
// the conversation); with none, the first switched-on watcher in the order it was attached, a
// monitoring agent bound as the inbox's own agent ahead of the observers attached to it.

export interface MediaReaderCandidates {
  // `Inbox.agentId`'s agent, when the inbox has one.
  bound: {
    agentId: bigint;
    enabled: boolean;
    settings: unknown;
    // False for a test agent the conversation never activated: it does not answer there.
    answers?: boolean;
  } | null;
  // The inbox's observers, in the order they were attached (`InboxObserver.id`).
  observers: { agentId: bigint; enabled: boolean; settings: unknown }[];
}

export interface MediaReader {
  agentId: bigint;
  settings: unknown;
  // The inbox's own agent's settings, switched on or not: a gate it keeps on the customer still
  // holds when the reader is an observer (recovery reads it, docs/stt.md).
  boundSettings?: unknown;
}

export function pickMediaReader(c: MediaReaderCandidates): MediaReader | null {
  // A bound agent reads in any mode: answering (production, test), or as the inbox's own watcher,
  // which comes before the attached ones.
  if (c.bound?.enabled && c.bound.answers !== false)
    return { agentId: c.bound.agentId, settings: c.bound.settings };
  const first = c.observers.find((o) => o.enabled);
  return first ? { agentId: first.agentId, settings: first.settings } : null;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Only Chatwoot-confirmed observers count: a row still waiting for its attach receives no delivery.
export async function mediaReaderFor(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
  // Whether a bound test agent answers the conversation at hand (its /teste activation). Without
  // it a bound agent reads in any mode.
  testAnswers?: (bound: {
    settings: unknown;
    mode: string;
  }) => Promise<boolean>,
): Promise<MediaReader | null> {
  const found = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        agentId: true,
        observers: {
          where: { attachedAt: { not: null } },
          orderBy: { id: "asc" },
          select: {
            agent: { select: { id: true, enabled: true, settings: true } },
          },
        },
      },
    });
    if (!inbox) return { inbox: null, bound: null };
    const bound = inbox.agentId
      ? await db.agent.findUnique({
          where: { id: inbox.agentId },
          select: { id: true, enabled: true, settings: true, mode: true },
        })
      : null;
    return { inbox, bound };
  });
  if (!found.inbox) return null;
  const { inbox, bound } = found;
  const answers =
    bound?.enabled && bound.mode === "test" && testAnswers
      ? await testAnswers(bound)
      : true;
  const reader = pickMediaReader({
    bound: bound
      ? {
          agentId: bound.id,
          enabled: bound.enabled,
          settings: bound.settings,
          answers,
        }
      : null,
    observers: inbox.observers.map((o) => ({
      agentId: o.agent.id,
      enabled: o.agent.enabled,
      settings: o.agent.settings,
    })),
  });
  return reader ? { ...reader, boundSettings: bound?.settings ?? null } : null;
}
