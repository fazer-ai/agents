import logger from "@/api/lib/logger";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import type { HandoffConfig } from "@/modules/handoff/settings";

// The transfer a guardrail makes: the `handoff` action gives the refused reply's case to a person
// instead of a canned refusal. Same two moves as `handoff_to_human`: status `open` first (it takes the
// conversation off the bot), then the assignment, best-effort. The target is the agent's own handoff
// setting (a pinned agent or team, else Chatwoot's routing), never a second one that could disagree.
//
// A transfer that did not land, thrown by a REACTIVE turn so the message stays owed: `blocked` and
// `empty` both settle it, while a throw is what the flush retries and the direct path leaves for
// recovery. The failure note is already posted, so the operator sees it on the first attempt.
export class GuardrailHandoffFailedError extends Error {
  constructor(direction: "input" | "output") {
    super(`guardrail hand-over (${direction}) did not reach Chatwoot`);
    this.name = "GuardrailHandoffFailedError";
  }
}

// Returns whether the conversation left `pending`. The caller decides what that means for the text
// it was about to send; this never throws.
export async function applyGuardrailHandoff(params: {
  client: Pick<
    ChatwootClient,
    | "toggleStatus"
    | "assignToAgent"
    | "assignTeam"
    | "sendPrivateNote"
    | "getConversation"
    | "listInboxMembers"
  >;
  conversationId: number;
  instanceId: bigint;
  handoff: HandoffConfig;
  direction: "input" | "output";
  flow: FlowContext;
  // The caller's withdrawal fence, asked before the status change and again between it and the
  // assignment: a `/reset` or an agent switched off meanwhile opens nothing, and one that lands
  // while the status change is in flight is not followed by a routing write.
  stillWanted?: () => Promise<boolean>;
}): Promise<boolean> {
  const { client, conversationId, direction, flow } = params;
  // Asked before the status change, which cannot be undone: the caller's own ask came before
  // whatever it waited for since, and a turn withdrawn meanwhile opens nothing.
  if (params.stillWanted && !(await params.stillWanted())) return false;
  try {
    await client.toggleStatus(conversationId, "open");
  } catch (err) {
    logger.warn(
      { err, conversationId: String(conversationId) },
      "guardrail handoff: could not open the conversation",
    );
    emitFlowEvent(flow, {
      stage: "handoff",
      status: "error",
      level: "warn",
      detail: { outcome: "guardrail_handoff_failed", direction },
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    // The screening's note already said the case was asked to go to the team; this is the half the
    // person reading it needs next. Best-effort like the note it corrects.
    await client
      .sendPrivateNote(
        conversationId,
        "Guardrail: não consegui passar a conversa para a equipe. Ela continua com o agente, e nada foi enviado ao cliente.",
      )
      .catch(() => {});
    return false;
  }
  const assigned = await assignPinnedTarget({
    client,
    conversationId,
    instanceId: params.instanceId,
    handoff: params.handoff,
    stillWanted: params.stillWanted,
    flow,
    logLabel: "guardrail handoff",
  });
  emitFlowEvent(flow, {
    stage: "handoff",
    status: "ok",
    detail: { outcome: "guardrail_handoff", direction, assigned },
  });
  return true;
}
