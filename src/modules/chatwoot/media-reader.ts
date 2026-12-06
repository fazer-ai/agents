import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";

// WHO READS A MESSAGE'S MEDIA AND REMEMBERS THE MESSAGE, one role and a fact of the message (docs/stt.md,
// "Who reads a message's media"): read once, with this agent's speech-to-text, vision and contact gate,
// and written into memory by the same agent. It is the agent that answers the inbox (switched on, in
// production, or in test inside a conversation /teste activated); with none, the first switched-on
// watcher in the order attached, a monitoring agent bound as the inbox's own agent ahead of the
// observers. Only an agent with a route (a bot on the account) that could have received the event
// counts. `messageKeeper` elects it once and stores it, so every later path reads the same agent.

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
// `receivedBy`, when given, keeps only the agents that could have received an event received then: a
// binding, an attach or a bot made later never got it, unless the ledger already holds this message's
// delivery on that agent's bot (`messageId`), which no clock can argue with. A read that fails
// rejects: who reads and remembers is never guessed, and callers retry. Callers that ask about a
// message go through `messageKeeper`, which elects once and stores the answer.
export async function mediaReaderFor(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
  conversationRowId: bigint | null = null,
  receivedBy: Date | null = null,
  messageId: number | null = null,
): Promise<MediaReader | null> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        agentId: true,
        responderBoundAt: true,
        chatwootInstanceId: true,
        observers: {
          where: { attachedAt: { not: null } },
          orderBy: { id: "asc" },
          select: {
            attachedAt: true,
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
    const bots = new Map(
      (
        await db.chatwootAgentBot.findMany({
          where: {
            tenantId,
            chatwootInstanceId: inbox.chatwootInstanceId,
            agentId: { in: candidates },
          },
          select: { agentId: true, chatwootAgentBotId: true, createdAt: true },
        })
      ).map((b) => [b.agentId, b]),
    );
    // When each candidate started receiving this inbox's events: its binding (a NULL
    // `responderBoundAt` predates everything, as `responderCoversMessage` reads it) or attach, and its
    // bot, whichever is later.
    const since = new Map<bigint, Date | null>();
    if (bound)
      since.set(bound.id, laterOf(inbox.responderBoundAt, bots.get(bound.id)));
    for (const o of inbox.observers)
      since.set(o.agent.id, laterOf(o.attachedAt, bots.get(o.agent.id)));
    const late =
      receivedBy === null
        ? []
        : candidates.filter((id) => {
            const at = since.get(id);
            return at != null && at > receivedBy;
          });
    // The ledger's direct evidence for a candidate the clocks leave out: a delivery of this message on
    // its bot that could still see its binding (never claimed, or claimed since).
    const delivered = new Set<bigint>();
    if (late.length > 0 && messageId !== null && conversationRowId !== null) {
      const conv = await db.conversation.findUnique({
        where: { id: conversationRowId },
        select: { chatwootConversationId: true },
      });
      for (const id of late) {
        const bot = bots.get(id);
        const at = since.get(id);
        if (!bot || !conv || at == null) continue;
        const seen = await db.chatwootWebhookDelivery.count({
          where: {
            chatwootInstanceId: inbox.chatwootInstanceId,
            conversationId: conv.chatwootConversationId,
            OR: [
              { inboundMessageId: messageId },
              { humanReplyMessageId: messageId },
            ],
            routeAgentBotId: bot.chatwootAgentBotId,
            AND: [{ OR: [{ claimedAt: null }, { claimedAt: { gte: at } }] }],
          },
        });
        if (seen > 0) delivered.add(id);
      }
    }
    const received = (id: bigint) =>
      bots.has(id) && (!late.includes(id) || delivered.has(id));
    const reader = pickMediaReader({
      bound: bound
        ? {
            agentId: bound.id,
            enabled: bound.enabled,
            settings: bound.settings,
            mode: bound.mode,
            testActive,
            hasRoute: received(bound.id),
          }
        : null,
      observers: inbox.observers.map((o) => ({
        agentId: o.agent.id,
        enabled: o.agent.enabled,
        settings: o.agent.settings,
        mode: o.agent.mode,
        hasRoute: received(o.agent.id),
      })),
    });
    return reader
      ? { ...reader, boundSettings: bound?.settings ?? null }
      : null;
  });
}

function laterOf(
  at: Date | null,
  bot: { createdAt: Date } | undefined,
): Date | null {
  if (!bot) return at;
  return at === null || bot.createdAt > at ? bot.createdAt : at;
}

// The keeper of one message, elected once. The first caller elects among the agents that could have
// received the event (`receivedBy`: the first receipt of it on our clock, or for a message no delivery
// carried, its own time) and stores the answer with insert-if-absent, so a concurrent caller reads the
// same winner. Every later caller reads the stored agent, with its settings as they are now. A
// message the mirror cannot name (no conversation row or no message id) is not stored, and is asked of
// the bindings now. Rejects when the row or the election cannot be read: callers retry rather than
// decide on a guess.
export async function messageKeeper(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint | null;
  messageId: number | null | undefined;
  receivedBy: Date | null;
  base: PrismaClient;
}): Promise<MediaReader | null> {
  const { tenantId, inboxId, conversationRowId, base } = args;
  const messageId = args.messageId ?? null;
  if (conversationRowId === null || messageId === null)
    return mediaReaderFor(
      tenantId,
      inboxId,
      base,
      conversationRowId,
      args.receivedBy,
    );
  const stored = await readKeeper(tenantId, conversationRowId, messageId, base);
  if (stored !== undefined) return keeperOf(tenantId, inboxId, stored, base);
  const elected = await mediaReaderFor(
    tenantId,
    inboxId,
    base,
    conversationRowId,
    args.receivedBy,
    messageId,
  );
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.messageKeeper.createMany({
      data: [
        {
          tenantId,
          conversationId: conversationRowId,
          messageId,
          agentId: elected?.agentId ?? null,
        },
      ],
      skipDuplicates: true,
    }),
  );
  const winner = await readKeeper(tenantId, conversationRowId, messageId, base);
  // NOTE: Gone between the two statements only if its agent was deleted, which takes the row with it.
  if (winner === undefined || winner === (elected?.agentId ?? null))
    return elected;
  return keeperOf(tenantId, inboxId, winner, base);
}

// The stored keeper of a message, for a path reading history no delivery may have carried (the
// occurrence recovery): undefined when no path elected one, and the caller then reads with the inbox's
// reader of now, without storing it, since no agent's receipt dates an event nobody delivered.
export async function storedMessageKeeper(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint;
  messageId: number;
  base: PrismaClient;
}): Promise<MediaReader | null | undefined> {
  const stored = await readKeeper(
    args.tenantId,
    args.conversationRowId,
    args.messageId,
    args.base,
  );
  return stored === undefined
    ? undefined
    : keeperOf(args.tenantId, args.inboxId, stored, args.base);
}

// A message nobody kept at its election, handed inside the same delivery to an agent that observes
// it now (switched to monitoring while its turn ran): that agent keeps it. Only an empty election is
// filled, so a message never has two keepers. Rejects when the row cannot be written or read.
export async function adoptMessageKeeper(args: {
  tenantId: bigint;
  inboxId: bigint;
  conversationRowId: bigint;
  messageId: number;
  agentId: bigint;
  base: PrismaClient;
}): Promise<MediaReader | null> {
  await runScopedOn(args.base, sysCtx(args.tenantId), (db) =>
    db.messageKeeper.updateMany({
      where: {
        conversationId: args.conversationRowId,
        messageId: args.messageId,
        agentId: null,
      },
      data: { agentId: args.agentId },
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

// The stored agent id, null for "nobody keeps it", undefined when not elected yet.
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
      select: { id: true, settings: true, mode: true },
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
      settings: agent.settings,
      mode: agent.mode,
      boundSettings,
    };
  });
}
