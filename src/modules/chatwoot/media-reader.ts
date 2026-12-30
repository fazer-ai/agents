import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import { botsOn } from "@/modules/conversations/held";
import {
  responderBotIds,
  responderOf,
} from "@/modules/conversations/responder";
import { effectiveAssignee, shouldBotHandle } from "./normalize";

// WHO READS A MESSAGE'S MEDIA, and pays for it (docs/stt.md, "Who reads a message's media"). The
// reading belongs to the message, not to the agent that consumes it: a voice note or a file is read
// once, with this agent's speech-to-text and vision settings, and every consumer of the conversation
// (memory, the monitoring transcript, occurrence analysis) uses that one reading. The agent is the
// one that answers the conversation (switched on, in production, or in test inside a conversation
// /teste activated that its bot holds); with none, the first switched-on watcher in the order it was
// attached, a monitoring agent bound as the inbox's own agent ahead of the observers attached to it.
// Only an agent with a route counts: its own bot on the instance.

export interface MediaReaderCandidates {
  // `Inbox.agentId`'s agent, when the inbox has one.
  bound: {
    agentId: bigint;
    enabled: boolean;
    settings: unknown;
    // False for a test agent that does not answer this conversation, or an agent with no route.
    answers?: boolean;
  } | null;
  // The inbox's observers, in the order they were attached (`InboxObserver.id`).
  observers: {
    agentId: bigint;
    enabled: boolean;
    settings: unknown;
    hasRoute?: boolean;
  }[];
}

export interface MediaReader {
  agentId: bigint;
  settings: unknown;
  // The inbox's own agent's settings, switched on or not: a gate it keeps on the customer still
  // holds when the reader is an observer (recovery reads it, docs/stt.md).
  boundSettings?: unknown;
}

export function pickMediaReader(c: MediaReaderCandidates): MediaReader | null {
  // A bound agent reads in any mode it answers in: production, test where it answers, or as the
  // inbox's own watcher, which comes before the attached ones.
  if (c.bound?.enabled && c.bound.answers !== false)
    return { agentId: c.bound.agentId, settings: c.bound.settings };
  const first = c.observers.find((o) => o.enabled && o.hasRoute !== false);
  return first ? { agentId: first.agentId, settings: first.settings } : null;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Only Chatwoot-confirmed observers count: a row still waiting for its attach receives no delivery.
// Every caller names the conversation, since a test agent's answer is the conversation's. A read that
// fails throws, the episode's sibling included: a different agent is never the answer to an
// unreadable one.
export async function mediaReaderFor(
  tenantId: bigint,
  inboxId: bigint,
  base: PrismaClient,
  at: {
    chatwootConversationId: number | null;
    // What a live delivery knows of its own event, which the stored row cannot say: whether the
    // inbox's own agent received this message (bound after its emission, it never did), the payload's
    // assignee beside the mirrored row's, resolved for each candidate so every route elects the same
    // agent, and the status the delivery settled (a later write to the row is another instant). Absent
    // for a caller with no delivery (recovery, a turn's fill), which reads the stored row alone.
    live?: {
      boundCovers: boolean;
      status: string | null;
      payload: {
        stated: boolean;
        assigneeType: string | null;
        assigneeId: number | null;
      };
      mirror: { assigneeType: string | null; assigneeId: number | null };
    };
  },
): Promise<MediaReader | null> {
  const found = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const {
      agentId: answering,
      handover,
      inbox,
    } = await responderOf(
      db,
      {
        conversation: { tenantId, conversationId: at.chatwootConversationId },
        stored: inboxId,
      },
      {
        inbox: {
          chatwootInstanceId: true,
          chatwootInboxId: true,
          observers: {
            where: { attachedAt: { not: null } },
            orderBy: { id: "asc" },
            select: {
              agent: { select: { id: true, enabled: true, settings: true } },
            },
          },
        },
      },
    );
    if (!inbox) return null;
    const bound = answering
      ? await db.agent.findUnique({
          where: { id: answering },
          select: { id: true, enabled: true, settings: true, mode: true },
        })
      : null;
    const bots = await responderBotIds(db, inbox.chatwootInstanceId, [
      ...(bound ? [bound.id] : []),
      ...inbox.observers.map((o) => o.agent.id),
    ]);
    const conv =
      at.chatwootConversationId !== null
        ? await db.conversation.findUnique({
            where: {
              tenantId_chatwootInstanceId_chatwootConversationId: {
                tenantId,
                chatwootInstanceId: inbox.chatwootInstanceId,
                chatwootConversationId: at.chatwootConversationId,
              },
            },
            select: {
              testActivatedAt: true,
              contactId: true,
              status: true,
              assigneeType: true,
              assigneeId: true,
            },
          })
        : null;
    // Handed over, whichever bot of ours holds it, it is the answering agent's.
    const handedOver =
      handover === null
        ? null
        : await botsOn(db, inbox.chatwootInstanceId, { botId: null, handover });
    return { inbox, bound, bots, conv, handedOver };
  });
  if (found === null) return null;
  const { inbox, bound, bots, conv, handedOver } = found;
  const botOf = (agentId: bigint) => bots.get(agentId) ?? null;
  const holdersOf = (agentId: bigint) => handedOver ?? botOf(agentId);
  const hasRoute = (agentId: bigint) => botOf(agentId) !== null;
  // Beside a bound responder, a watcher whose bot holds the conversation is delivered down the
  // responder's path, not as a watcher, so it reads nothing there. Held by the witness that routes the
  // delivery (`observerRuntimeForRoute`): the payload when it names an assignee, else the mirror.
  const routing = at.live
    ? at.live.payload.stated
      ? at.live.payload
      : at.live.mirror
    : conv;
  const heldAsResponder = (agentId: bigint) =>
    bound !== null &&
    routing?.assigneeType === "AgentBot" &&
    routing.assigneeId != null &&
    routing.assigneeId === botOf(agentId);
  // A test agent answers a conversation its bot holds, inside an episode /teste activated. Live, the
  // holder is resolved as the candidate's own route resolves it (`effectiveAssignee` with its bot).
  const holderFor = (b: NonNullable<typeof bound>) =>
    conv === null
      ? null
      : at.live
        ? {
            ...effectiveAssignee(at.live.payload, at.live.mirror, {
              ourAgentBotId: holdersOf(b.id),
            }),
            status: at.live.status,
          }
        : {
            assigneeType: conv.assigneeType,
            status: conv.status,
            assigneeId: conv.assigneeId,
          };
  const testAnswers = async (b: NonNullable<typeof bound>) => {
    const holder = holderFor(b);
    return (
      conv !== null &&
      holder !== null &&
      shouldBotHandle(holder, { ourAgentBotId: holdersOf(b.id) }) &&
      (await episodeTestActivatedAt({
        tenantId,
        instanceId: inbox.chatwootInstanceId,
        cfg: readChannelRedirectConfig(b.settings),
        agentMode: b.mode,
        conv: {
          testActivatedAt: conv.testActivatedAt,
          contactId: conv.contactId,
          chatwootInboxId: inbox.chatwootInboxId,
        },
        base,
        strict: true,
      })) !== null
    );
  };
  const reader = pickMediaReader({
    bound: bound
      ? {
          agentId: bound.id,
          enabled: bound.enabled,
          settings: bound.settings,
          answers:
            hasRoute(bound.id) &&
            (at.live?.boundCovers ?? true) &&
            (bound.mode !== "test" ||
              !bound.enabled ||
              (await testAnswers(bound))),
        }
      : null,
    observers: inbox.observers.map((o) => ({
      agentId: o.agent.id,
      enabled: o.agent.enabled,
      settings: o.agent.settings,
      hasRoute: hasRoute(o.agent.id) && !heldAsResponder(o.agent.id),
    })),
  });
  return reader ? { ...reader, boundSettings: bound?.settings ?? null } : null;
}

// Whether `agentId`, running a turn of the conversation, is the one that reads its media: the
// elected reader, or, with none anywhere, the responder whose turn it is. Unreadable reads nothing.
// A conversation with no inbox row has no election to ask, and the turn's agent reads as before.
export async function turnReadsMedia(
  tenantId: bigint,
  inboxId: bigint | null,
  chatwootConversationId: number,
  agentId: bigint,
  base: PrismaClient,
): Promise<boolean> {
  if (inboxId === null) return true;
  const reader = await mediaReaderFor(tenantId, inboxId, base, {
    chatwootConversationId,
  }).catch(() => undefined);
  if (reader === undefined) return false;
  return reader === null || reader.agentId === agentId;
}
