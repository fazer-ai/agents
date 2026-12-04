import logger from "@/api/lib/logger";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { type HandoffConfig, pinnedHandoffTarget } from "./settings";
import { pinnedAgentMembership } from "./targets";

// The Chatwoot inbox a conversation is in, or null when it cannot be read.
async function conversationInbox(
  client: Pick<ChatwootClient, "getConversation">,
  conversationId: number,
): Promise<number | null> {
  try {
    return (
      parseLiveConversation(await client.getConversation(conversationId))
        ?.inboxId ?? null
    );
  } catch {
    return null;
  }
}

export type PinnedAssignment =
  | "agent"
  | "team"
  | "routing"
  | "not_inbox_member"
  | "failed"
  | "withdrawn";

// THE ASSIGNMENT HALF OF A TRANSFER THE RUNTIME MAKES ON ITS OWN, after the status change already
// took the conversation off the bot: the operator's pinned agent or team, else Chatwoot's routing.
// One place, so every hand-over that has no model choosing a target lands where `handoff_to_human`
// would. A pinned agent who is not a member of the conversation's inbox is not assigned (they do not
// see that inbox), and the reason is a warn line on `flow` when the caller has one.
// Best-effort and never throws: a failure leaves the conversation open, with a warn line.
export async function assignPinnedTarget(params: {
  client: Pick<
    ChatwootClient,
    "assignToAgent" | "assignTeam" | "getConversation" | "listInboxMembers"
  >;
  conversationId: number;
  instanceId: bigint;
  handoff: HandoffConfig;
  // Asked before the write: a `/reset` or a superseding run must not be followed by a routing write.
  stillWanted?: () => Promise<boolean>;
  flow?: FlowContext;
  logLabel: string;
}): Promise<PinnedAssignment> {
  const { client, conversationId } = params;
  const target = pinnedHandoffTarget(params.handoff, params.instanceId);
  if (!target) return "routing";
  if (target.kind === "agent") {
    // The conversation's inbox, read from Chatwoot: unreadable assigns, as an unreadable member
    // list does, since the editor only offers members.
    const inboxId = await conversationInbox(client, conversationId);
    if (
      inboxId != null &&
      (await pinnedAgentMembership(
        client,
        params.instanceId,
        inboxId,
        target.id,
      )) === "not_member"
    ) {
      logger.warn(
        { conversationId: String(conversationId), inboxId },
        `${params.logLabel}: opened, the pinned agent is not a member of the conversation's inbox`,
      );
      if (params.flow)
        emitFlowEvent(params.flow, {
          stage: "handoff",
          level: "warn",
          status: "skipped",
          detail: {
            outcome: "pinned_not_inbox_member",
            via: params.logLabel,
            agentId: target.id,
            inboxId,
          },
        });
      return "not_inbox_member";
    }
  }
  if (params.stillWanted && !(await params.stillWanted())) return "withdrawn";
  try {
    if (target.kind === "agent")
      await client.assignToAgent(conversationId, target.id);
    else await client.assignTeam(conversationId, target.id);
    return target.kind;
  } catch (err) {
    logger.warn(
      { err, conversationId: String(conversationId) },
      `${params.logLabel}: opened, but the pinned target could not be assigned`,
    );
    return "failed";
  }
}
