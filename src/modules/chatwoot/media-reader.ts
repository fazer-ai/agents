import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";

// WHO READS A MESSAGE'S MEDIA AND REMEMBERS THE MESSAGE, one role and a fact of the message (docs/stt.md,
// "Who reads a message's media"): read once, with this agent's speech-to-text, vision and contact gate,
// and written into memory by the same agent. It is the agent that answers the inbox (switched on, in
// production, or in test inside a conversation /teste activated); with none, the first switched-on
// watcher in the order attached, a monitoring agent bound as the inbox's own agent ahead of the
// observers. Only an agent with a bot on the account counts. `messageKeeper` elects it once and
// stores it, so every later path reads the same agent, whichever route carries the message.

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
  // Its switch now: a stored keeper switched off since reads and remembers nothing, and is not
  // replaced.
  enabled: boolean;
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
      enabled: true,
      settings: c.bound.settings,
      mode: c.bound.mode,
    };
  const first = c.observers.find((o) => o.enabled && o.hasRoute !== false);
  return first
    ? {
        agentId: first.agentId,
        enabled: true,
        settings: first.settings,
        mode: first.mode,
      }
    : null;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Only Chatwoot-confirmed observers count, and `arriving`, the agent of a route delivering inside its
// attach window: its delivery is the fact that it observes. `conversationRowId` is the conversation
// being read, which a test-mode agent's activation is asked of (its own /teste stamp, or its redirect
// episode's); without one a test agent is not the reader. A read that fails rejects: who reads and
// remembers is never guessed, and callers retry. Callers that ask about a message go through
// `messageKeeper`, which elects once and stores the answer.
export async function mediaReaderFor(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
  conversationRowId: bigint | null = null,
  arriving: ArrivingObserver | null = null,
  // Only the watchers: for a watcher's route, which does not file a message under the responder.
  watchersOnly = false,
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
    const bound =
      inbox.agentId && !watchersOnly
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
    const observers: {
      id: bigint;
      enabled: boolean;
      settings: unknown;
      mode?: string;
    }[] = inbox.observers.map((o) => o.agent);
    if (
      arriving !== null &&
      arriving.agentId !== bound?.id &&
      !observers.some((o) => o.id === arriving.agentId)
    )
      observers.push({
        id: arriving.agentId,
        enabled: arriving.enabled,
        settings: arriving.settings,
        mode: arriving.mode,
      });
    // An agent with no bot on this account is not connected to the inbox at all.
    const bots = new Set(
      (
        await db.chatwootAgentBot.findMany({
          where: {
            tenantId,
            chatwootInstanceId: inbox.chatwootInstanceId,
            agentId: {
              in: [...(bound ? [bound.id] : []), ...observers.map((o) => o.id)],
            },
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
            hasRoute: bots.has(bound.id),
          }
        : null,
      observers: observers.map((o) => ({
        agentId: o.id,
        enabled: o.enabled,
        settings: o.settings,
        mode: o.mode,
        hasRoute: bots.has(o.id),
      })),
    });
    return reader
      ? { ...reader, boundSettings: bound?.settings ?? null }
      : null;
  });
}

// The agent of a route delivering inside its attach window, before Chatwoot confirmed it.
export interface ArrivingObserver {
  agentId: bigint;
  enabled: boolean;
  settings: unknown;
  mode?: string;
}

// Whose memory a message a watcher's route appends is filed under: the message's keeper, switched on,
// when it is a watcher, or the responder that received the message (`responderCovers`, the ledger's
// and the clock's answer the watcher's route already asks). A responder that never received it, or a
// keeper switched off since, leaves it to the first watcher switched on, as the bindings are now. Null
// when no watcher qualifies, and the caller files it under its own agent.
export async function watcherRouteOwner(args: {
  tenantId: bigint;
  inboxId: bigint;
  keeper: MediaReader | null;
  conversationRowId: bigint | null;
  responderCovers: boolean;
  base: PrismaClient;
}): Promise<MediaReader | null> {
  const { tenantId, inboxId, keeper, base } = args;
  if (keeper?.enabled) {
    const inbox = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.inbox.findUnique({
        where: { id: inboxId },
        select: { agentId: true },
      }),
    );
    if (inbox?.agentId !== keeper.agentId || args.responderCovers)
      return keeper;
  }
  return mediaReaderFor(
    tenantId,
    inboxId,
    base,
    args.conversationRowId,
    null,
    true,
  );
}

// The keeper of one message, elected once. The first caller elects over the bindings as they are and
// stores the answer with insert-if-absent, so a concurrent caller reads the same winner. Nothing here
// asks which route received the event: every route that carries the message reads its media with
// this agent's settings, so an election its own route never sees costs a reading, never the media. Every later caller reads the stored agent, with its settings as they are now. A
// message the mirror cannot name (no conversation row or no message id) is not stored, and is asked of
// the bindings now. Rejects when the row or the election cannot be read: callers retry rather than
// decide on a guess.
export async function messageKeeper(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint | null;
  messageId: number | null | undefined;
  arriving?: ArrivingObserver | null;
  base: PrismaClient;
}): Promise<MediaReader | null> {
  const { tenantId, inboxId, conversationRowId, base } = args;
  const messageId = args.messageId ?? null;
  const arriving = args.arriving ?? null;
  if (conversationRowId === null || messageId === null)
    return mediaReaderFor(tenantId, inboxId, base, conversationRowId, arriving);
  const stored = await readKeeper(tenantId, conversationRowId, messageId, base);
  if (stored !== undefined) return keeperOf(tenantId, inboxId, stored, base);
  const elected = await mediaReaderFor(
    tenantId,
    inboxId,
    base,
    conversationRowId,
    arriving,
  );
  // An empty election is not stored: a later delivery (an observer whose attach lands meanwhile)
  // elects again instead of reading "nobody" for good.
  if (elected === null) return null;
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.messageKeeper.createMany({
      data: [
        {
          tenantId,
          conversationId: conversationRowId,
          messageId,
          agentId: elected.agentId,
        },
      ],
      skipDuplicates: true,
    }),
  );
  const winner = await readKeeper(tenantId, conversationRowId, messageId, base);
  // NOTE: Gone between the two statements only if its agent was deleted, which takes the row with it.
  if (winner === undefined || winner === elected.agentId) return elected;
  return keeperOf(tenantId, inboxId, winner, base);
}

// The stored keepers of a conversation's messages, for a path reading history no delivery may have
// carried (the occurrence recovery), in two reads whatever the count: a message no path elected one for
// is absent from the map, and the caller then reads with the inbox's reader of now, without storing
// it, since nobody delivered the event its election would be about.
export async function storedMessageKeepers(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint;
  messageIds: number[];
  base: PrismaClient;
}): Promise<Map<number, MediaReader | null>> {
  const out = new Map<number, MediaReader | null>();
  if (args.messageIds.length === 0) return out;
  return runScopedOn(args.base, sysCtx(args.tenantId), async (db) => {
    const rows = await db.messageKeeper.findMany({
      where: {
        conversationId: args.conversationRowId,
        messageId: { in: args.messageIds },
      },
      select: { messageId: true, agentId: true },
    });
    const ids = [
      ...new Set(rows.flatMap((r) => (r.agentId === null ? [] : [r.agentId]))),
    ];
    const inbox = await db.inbox.findUnique({
      where: { id: args.inboxId },
      select: { agentId: true },
    });
    const agents = new Map(
      (
        await db.agent.findMany({
          where: {
            id: { in: [...ids, ...(inbox?.agentId ? [inbox.agentId] : [])] },
          },
          select: { id: true, enabled: true, settings: true, mode: true },
        })
      ).map((a) => [a.id, a]),
    );
    const boundSettings = inbox?.agentId
      ? (agents.get(inbox.agentId)?.settings ?? null)
      : null;
    for (const r of rows) {
      const agent = r.agentId === null ? undefined : agents.get(r.agentId);
      out.set(
        r.messageId,
        agent === undefined
          ? null
          : {
              agentId: agent.id,
              enabled: agent.enabled,
              settings: agent.settings,
              mode: agent.mode,
              boundSettings,
            },
      );
    }
    return out;
  });
}

// A message nobody kept at its election, handed inside the same delivery to an agent that observes
// it now (switched to monitoring while its turn ran): that agent keeps it. Written only where none is
// stored, so a message never has two keepers. Rejects when the row cannot be written or read.
export async function adoptMessageKeeper(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint;
  messageId: number;
  agentId: bigint;
  base: PrismaClient;
}): Promise<MediaReader | null> {
  await runScopedOn(args.base, sysCtx(args.tenantId), (db) =>
    db.messageKeeper.createMany({
      data: [
        {
          tenantId: args.tenantId,
          conversationId: args.conversationRowId,
          messageId: args.messageId,
          agentId: args.agentId,
        },
      ],
      skipDuplicates: true,
    }),
  );
  const stored = await readKeeper(
    args.tenantId,
    args.conversationRowId,
    args.messageId,
    args.base,
  );
  return keeperOf(args.tenantId, args.inboxId, stored ?? null, args.base);
}

// The stored agent id, undefined when not elected yet (an empty election is not stored).
async function readKeeper(
  tenantId: bigint,
  conversationRowId: bigint,
  messageId: number,
  base: PrismaClient,
): Promise<bigint | null | undefined> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.messageKeeper.findUnique({
      where: {
        conversationId_messageId: {
          conversationId: conversationRowId,
          messageId,
        },
      },
      select: { agentId: true },
    }),
  );
  return row === null ? undefined : row.agentId;
}

async function keeperOf(
  tenantId: bigint,
  inboxId: bigint,
  agentId: bigint | null,
  base: PrismaClient,
): Promise<MediaReader | null> {
  if (agentId === null) return null;
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { id: true, enabled: true, settings: true, mode: true },
    });
    if (agent === null) return null;
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: { agentId: true },
    });
    const boundSettings =
      inbox?.agentId === agent.id
        ? agent.settings
        : inbox?.agentId
          ? ((
              await db.agent.findUnique({
                where: { id: inbox.agentId },
                select: { settings: true },
              })
            )?.settings ?? null)
          : null;
    return {
      agentId: agent.id,
      enabled: agent.enabled,
      settings: agent.settings,
      mode: agent.mode,
      boundSettings,
    };
  });
}
