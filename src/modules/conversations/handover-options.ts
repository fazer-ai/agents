import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import {
  ConflictError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import {
  type CannotTake,
  notChecked,
  TAKEN_SELECT,
  whyCannotTake,
} from "./handover-taker";
import { ourBotIds } from "./held";
import { loadedResponder, responderSelect } from "./responder";
import { requireLiveAttachment } from "./service";
import { readUnanswered } from "./unanswered";

// WHAT A PERSON SEES BEFORE HANDING A CONVERSATION OVER: who has it, which agents can take it and why the
// others cannot, and whether the one chosen answers at once. Read from the same rules the handover refuses by.

export interface HandoverOption {
  id: string;
  name: string;
  // The agent of the inbox, so choosing it gives the conversation back.
  ofInbox: boolean;
  // Null when it can take the conversation. `same-agent`: it has it already.
  reason: CannotTake | "same-agent" | null;
}

// Who has a conversation, as it goes back with the handover: `agent`, or `team:` and the id of the person in
// Chatwoot, if any, or `closed:` and the same when it is resolved. So a person who takes it, or closes it,
// while the choice is being made is told from the one who was there.
export type SeenHolder = "agent" | `${"team" | "closed"}:${number | ""}`;
export const SEEN_HOLDER = /^(agent|(team|closed):\d{0,10})$/;

export interface HandoverOptions {
  // Why none can be chosen, or null.
  blocked:
    | "no-inbox-agent"
    | "inbox-not-attached"
    | "another-bot"
    | "in-progress"
    | null;
  withTeam: boolean;
  holder: SeenHolder;
  // What the chosen agent does first. `being-answered`: a reply to the customer is on its way.
  // `unknown`: Chatwoot did not say.
  first: "answers-now" | "waits-for-next" | "being-answered" | "unknown";
  agents: HandoverOption[];
}

// How many agents are asked about at once: each builds its config.
const AT_ONCE = 5;

export async function getHandoverOptions(
  ctx: TenantContext,
  conversationDbId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<HandoverOptions> {
  const { tenantId } = ctx;
  if (tenantId === null) throw new TenantTargetRequiredError();
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, ctx, fn);
  const at = await scoped(async (db) => {
    const conv = await db.conversation.findUnique({
      where: { id: conversationDbId },
      select: {
        ...TAKEN_SELECT,
        status: true,
        assigneeType: true,
        assigneeId: true,
        handoverRequest: { select: { expiresAt: true } },
        ...responderSelect({ id: true, chatwootInboxId: true }),
      },
    });
    return (
      conv && {
        conv,
        bots: await ourBotIds(db, conv.chatwootInstanceId),
        agents: await db.agent.findMany({
          select: { id: true, name: true },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
      }
    );
  });
  if (at === null)
    throw new NotFoundError(
      "conversation not found",
      "errors.conversationNotFound",
    );
  const { bots, agents } = at;
  const client = loadChatwootClient(tenantId, at.conv.chatwootInstanceId, {
    ...deps,
    base,
  });
  // Who has it is Chatwoot's to say, as when it is handed over. One that does not answer leaves what the mirror
  // has.
  const live = await client
    .then((c) => c.getConversation(at.conv.chatwootConversationId))
    .then(parseLiveConversation)
    .catch((err: unknown) => {
      logger.warn(
        { err },
        "conversations: could not read who has a conversation before a handover (conversation %s)",
        String(conversationDbId),
      );
      return null;
    });
  const conv = live
    ? {
        ...at.conv,
        status: live.status,
        assigneeType: live.assigneeType,
        assigneeId: live.assigneeId,
      }
    : at.conv;
  const { inbox, agentId, inboxAgentId } = loadedResponder(conv);
  const heldByBot = conv.status === "pending" && conv.assigneeType !== "User";
  const anotherBot =
    heldByBot && conv.assigneeId !== null && !bots.has(conv.assigneeId);
  const withTeam = !heldByBot;
  const reasonOf = async (id: bigint): Promise<HandoverOption["reason"]> => {
    if (!withTeam && id === agentId) return "same-agent";
    if (inbox === null) return null;
    const reason = await scoped((db) =>
      whyCannotTake(db, {
        tenantId,
        conversation: { ...conv, inbox },
        agentId: id,
        answersNow: true,
        base,
      }),
    ).catch((err: unknown) => notChecked(id, err));
    // Deleted since the list was read.
    return reason === "no-such-agent" ? "off" : reason;
  };
  const options: HandoverOption[] = [];
  for (let i = 0; i < agents.length; i += AT_ONCE)
    options.push(
      ...(await Promise.all(
        agents.slice(i, i + AT_ONCE).map(async (a) => ({
          id: String(a.id),
          name: a.name,
          ofInbox: a.id === inboxAgentId,
          reason: await reasonOf(a.id),
        })),
      )),
    );
  return {
    blocked:
      inboxAgentId === null
        ? "no-inbox-agent"
        : anotherBot
          ? "another-bot"
          : conv.handoverRequest && conv.handoverRequest.expiresAt > new Date()
            ? "in-progress"
            : withTeam && !(await attached())
              ? "inbox-not-attached"
              : null,
    withTeam,
    holder: withTeam
      ? `${conv.status === "resolved" ? "closed" : "team"}:${conv.assigneeType === "User" ? (conv.assigneeId ?? "") : ""}`
      : "agent",
    first: await whatHappensFirst(),
    agents: options,
  };

  // Asked only of a conversation the team has, which goes back to the inbox's bot in Chatwoot first.
  async function attached(): Promise<boolean> {
    try {
      await requireLiveAttachment(
        ctx,
        {
          chatwootInstanceId: conv.chatwootInstanceId,
          chatwootInboxId: inbox?.chatwootInboxId ?? null,
          agentId: inboxAgentId,
        },
        await client,
        base,
        conversationDbId,
      );
      return true;
    } catch (err) {
      return !(err instanceof ConflictError);
    }
  }

  async function whatHappensFirst(): Promise<HandoverOptions["first"]> {
    try {
      const { messageIds, owes } = await readUnanswered({
        tenantId: tenantId as bigint,
        conversationDbId,
        client: await client,
        base,
      });
      if (owes.length > 0) return "answers-now";
      return messageIds.length > 0 ? "being-answered" : "waits-for-next";
    } catch (err) {
      logger.warn(
        { err },
        "conversations: could not read what a customer waits for before a handover (conversation %s)",
        String(conversationDbId),
      );
      return "unknown";
    }
  }
}
