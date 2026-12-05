import logger from "@/api/lib/logger";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { type HandoffConfig, pinnedHandoffTarget } from "./settings";
import { conversationInboxId, pinnedAgentMembership } from "./targets";

export type PinnedAssignment =
  | "agent"
  | "team"
  | "routing"
  | "failed"
  | "withdrawn";

// THE ASSIGNMENT HALF OF A TRANSFER THE RUNTIME MAKES ON ITS OWN, after the status change already
// took the conversation off the bot: the operator's pinned agent or team, else Chatwoot's routing.
// One place, so every hand-over that has no model choosing a target lands where `handoff_to_human`
// would. A pinned agent is assigned only when Chatwoot confirms they are a member of the
// conversation's inbox (someone outside it does not see the conversation). Otherwise, including when
// the inbox or its members cannot be read, the conversation is left to Chatwoot's routing
// (`routing`), and the reason is a warn line on `flow` when the caller has one.
// Best-effort and never throws: a failure leaves the conversation open, with a warn line.
export async function assignPinnedTarget(params: {
  client: Pick<
    ChatwootClient,
    "assignToAgent" | "assignTeam" | "getConversation" | "listInboxMembers"
  >;
  conversationId: number;
  instanceId: bigint;
  handoff: HandoffConfig;
  // Asked before the write: a `/reset`, a superseding run or a person who took the conversation
  // must not be followed by a routing write.
  stillWanted?: () => Promise<boolean>;
  flow?: FlowContext;
  logLabel: string;
}): Promise<PinnedAssignment> {
  const { client, conversationId } = params;
  const target = pinnedHandoffTarget(params.handoff, params.instanceId);
  if (!target) return "routing";
  if (target.kind === "agent") {
    const inboxId = await conversationInboxId(client, conversationId);
    const membership =
      inboxId == null
        ? "unknown"
        : await pinnedAgentMembership(
            client,
            params.instanceId,
            inboxId,
            target.id,
          );
    if (membership !== "member") {
      const outcome =
        membership === "not_member"
          ? "pinned_not_inbox_member"
          : "pinned_membership_unreadable";
      logger.warn(
        { conversationId: String(conversationId), inboxId, outcome },
        `${params.logLabel}: opened, the pinned agent was not assigned (${outcome})`,
      );
      if (params.flow)
        emitFlowEvent(params.flow, {
          stage: "handoff",
          level: "warn",
          status: "skipped",
          detail: {
            outcome,
            via: params.logLabel,
            agentId: target.id,
            inboxId,
          },
        });
      return "routing";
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
