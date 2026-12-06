import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";

// WHO READS A MESSAGE'S MEDIA AND REMEMBERS THE MESSAGE, the one role both questions ask (docs/stt.md,
// "Who reads a message's media"). The reading belongs to the message, not to the agent that consumes
// it: a voice note or a file is read once, with this agent's speech-to-text and vision settings and
// under its contact gate, and the same agent writes the conversation's memory, so the memory holds
// that reading. The agent is the one that answers the inbox (switched on, in production, or in test
// inside a conversation /teste activated); with none, the first switched-on watcher in the order it
// was attached, a monitoring agent bound as the inbox's own agent ahead of the observers attached to
// it. Only an agent with a route (a bot on the account) counts, every candidate asked the same way.

export interface MediaReaderCandidates {
  // `Inbox.agentId`'s agent, when the inbox has one.
  // `testActive`: for a test-mode agent, whether /teste activated the conversation being read.
  // `hasRoute`: false when the agent has no bot on the account (deleted on Chatwoot, the console's
  // "missing"), so no delivery reaches it and it cannot read on arrival.
  bound: {
    agentId: bigint;
    enabled: boolean;
    settings: unknown;
    mode?: string;
    testActive?: boolean;
    hasRoute?: boolean;
  } | null;
  // The inbox's observers, in the order they were attached (`InboxObserver.id`).
  observers: {
    agentId: bigint;
    enabled: boolean;
    settings: unknown;
    mode?: string;
    hasRoute?: boolean;
  }[];
}

export interface MediaReader {
  agentId: bigint;
  settings: unknown;
  mode?: string;
  // The inbox's own agent's settings, switched on or not: a gate it keeps on the customer still
  // holds when the reader is an observer (recovery reads it, docs/stt.md).
  boundSettings?: unknown;
}

export function pickMediaReader(c: MediaReaderCandidates): MediaReader | null {
  // A bound agent reads when it answers (production, or test where /teste activated the
  // conversation), or as the inbox's own watcher, which comes before the attached ones. Outside an
  // activated conversation a test agent does not answer, so it does not read.
  if (
    c.bound?.enabled &&
    c.bound.hasRoute !== false &&
    (c.bound.mode !== "test" || c.bound.testActive)
  )
    return {
      agentId: c.bound.agentId,
      settings: c.bound.settings,
      mode: c.bound.mode,
    };
  const first = c.observers.find((o) => o.enabled && o.hasRoute !== false);
  return first
    ? { agentId: first.agentId, settings: first.settings, mode: first.mode }
    : null;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Only Chatwoot-confirmed observers count: a row still waiting for its attach receives no delivery.
// `conversationRowId` is the conversation being read, which a test-mode agent's activation is asked
// of (its own /teste stamp, or its redirect episode's); without one a test agent is not the reader.
// A read that fails rejects: who reads and remembers is never guessed, and callers retry.
export async function mediaReaderFor(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
  conversationRowId: bigint | null = null,
): Promise<MediaReader | null> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        agentId: true,
        chatwootInstanceId: true,
        observers: {
          where: { attachedAt: { not: null } },
          orderBy: { id: "asc" },
          select: {
            agent: {
              select: { id: true, enabled: true, settings: true, mode: true },
            },
          },
        },
      },
    });
    if (!inbox) return null;
    const bound = inbox.agentId
      ? await db.agent.findUnique({
          where: { id: inbox.agentId },
          select: { id: true, enabled: true, settings: true, mode: true },
        })
      : null;
    let testActive = false;
    if (bound?.enabled && bound.mode === "test" && conversationRowId !== null) {
      const conv = await db.conversation.findUnique({
        where: { id: conversationRowId },
        select: {
          testActivatedAt: true,
          contactId: true,
          inbox: { select: { chatwootInboxId: true } },
        },
      });
      testActive =
        conv !== null &&
        (await episodeTestActivatedAt({
          tenantId,
          instanceId: inbox.chatwootInstanceId,
          cfg: readChannelRedirectConfig(bound.settings),
          agentMode: bound.mode,
          conv: {
            testActivatedAt: conv.testActivatedAt,
            contactId: conv.contactId,
            chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
          },
          base,
          scoped: db,
        })) !== null;
    }
    // A route is the agent's bot on this account: an agent whose bot is gone receives no delivery.
    const candidates = [
      ...(bound ? [bound.id] : []),
      ...inbox.observers.map((o) => o.agent.id),
    ];
    const routed = new Set(
      (
        await db.chatwootAgentBot.findMany({
          where: {
            tenantId,
            chatwootInstanceId: inbox.chatwootInstanceId,
            agentId: { in: candidates },
          },
          select: { agentId: true },
        })
      ).map((b) => b.agentId),
    );
    const reader = pickMediaReader({
      bound: bound
        ? {
            agentId: bound.id,
            enabled: bound.enabled,
            settings: bound.settings,
            mode: bound.mode,
            testActive,
            hasRoute: routed.has(bound.id),
          }
        : null,
      observers: inbox.observers.map((o) => ({
        agentId: o.agent.id,
        enabled: o.agent.enabled,
        settings: o.agent.settings,
        mode: o.agent.mode,
        hasRoute: routed.has(o.agent.id),
      })),
    });
    return reader
      ? { ...reader, boundSettings: bound?.settings ?? null }
      : null;
  });
}
