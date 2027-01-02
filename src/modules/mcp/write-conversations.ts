import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import {
  getHandoverOptions,
  type SeenHolder,
} from "@/modules/conversations/handover-options";
import { refusalError } from "@/modules/conversations/handover-refusal";
import {
  changedSinceSeen,
  handOverByPerson,
} from "@/modules/conversations/handover-request";
import {
  assertConversationReengageable,
  reengageConversation,
} from "@/modules/conversations/reengage";
import {
  assertConversationReturnable,
  getConversationDetail,
  handoffConversation,
  returnConversationToAgent,
  setConversationStatus,
} from "@/modules/conversations/service";
import { tryDecisionsAgent } from "@/modules/decisions/try";
import type { VerifiedToken } from "./oauth/tokens";
import {
  err,
  gate,
  ok,
  parseMcpId,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP conversation-control write tools. These have EXTERNAL effect on a live customer conversation
// in Chatwoot; applying is NOT reversible, guarded by the MCP client's per-call approval plus the
// audit row each service records itself. This file only reads for the preview and hands down.

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

export async function conversationHandoff(
  principal: VerifiedToken,
  args: {
    conversation_id: string;
    assignee_id?: number | null;
    dry_run?: boolean;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  const assigneeId = args.assignee_id ?? null;
  const target = `conversation:${id}`;
  try {
    const current = await getConversationDetail(ctx, id, base);
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "handoff",
        target,
        currentStatus: current.status,
        currentAssigneeId: current.assigneeId,
        newAssigneeId: assigneeId,
        note: "Hands off to a human (sets status open, stops the bot). Calls Chatwoot.",
      });
    }
    await handoffConversation(ctx, id, assigneeId, {}, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

export async function conversationReturn(
  principal: VerifiedToken,
  args: { conversation_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  const target = `conversation:${id}`;
  try {
    const current = await getConversationDetail(ctx, id, base);
    if (args.dry_run !== false) {
      // NOTE: the preview refuses what the apply refuses (an inbox with no responder: unbound,
      // switched off, only observing, or with no bot on this Chatwoot). It calls Chatwoot, so it
      // uses the INJECTED `deps.makeClient`, never a fresh one that would reach the real instance
      // from a test.
      await assertConversationReturnable(
        ctx,
        id,
        { makeClient: deps.makeClient },
        base,
      );
      return ok({
        dryRun: true,
        action: "return",
        target,
        currentStatus: current.status,
        note: "Returns the conversation to the bot (hands it to the inbox's Agent Bot, which removes the human and sets status pending). Calls Chatwoot.",
      });
    }
    // The INJECTED factory here too, so both halves read the same Chatwoot.
    const outcome = await returnConversationToAgent(
      ctx,
      id,
      { makeClient: deps.makeClient },
      base,
    );
    // Reported, not swallowed: a takeover during the call leaves the conversation with the human who
    // claimed it, and an `applied: true` alone would tell the caller the agent has it back.
    return ok({ dryRun: false, applied: true, target, outcome });
  } catch (e) {
    return failOf(e);
  }
}

export async function conversationHandover(
  principal: VerifiedToken,
  args: {
    conversation_id: string;
    agent_id: string;
    holder?: string;
    dry_run?: boolean;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  const target = `conversation:${id}`;
  const client = { makeClient: deps.makeClient };
  try {
    if (args.dry_run !== false) {
      const options = await getHandoverOptions(ctx, id, client, base);
      const since = changedSinceSeen(
        args.holder as SeenHolder | undefined,
        options.holder,
      );
      if (since === "closed") throw refusalError("closed");
      if (since === "taken-over")
        return ok({
          dryRun: true,
          action: "handover",
          target,
          holder: options.holder,
          outcome: since,
          note: "Somebody took the conversation since, and keeps it. Nothing would change.",
        });
      if (options.blocked !== null) throw refusalError(options.blocked);
      const agent = options.agents.find((a) => a.id === String(agentId));
      const reason = agent === undefined ? "no-such-agent" : agent.reason;
      if (agent === undefined || reason !== null)
        throw refusalError(reason ?? "no-such-agent");
      return ok({
        dryRun: true,
        action: "handover",
        target,
        agent: { id: agent.id, name: agent.name },
        withTeam: options.withTeam,
        holder: options.holder,
        first: options.first,
        note: "This agent answers the conversation from now on. One the team has is brought back to pending in Chatwoot first.",
      });
    }
    const done = await handOverByPerson(
      ctx,
      id,
      agentId,
      client,
      base,
      args.holder as SeenHolder | undefined,
    );
    // `taken-over`: somebody took it meanwhile and keeps it. `in-progress`: Chatwoot did not answer, and it
    // is finished in the background.
    return ok({ dryRun: false, applied: true, target, ...done });
  } catch (e) {
    if (e instanceof AppError && e.translationKey === "errors.handoverClosed") {
      const { holder } = await getHandoverOptions(ctx, id, client, base);
      return err(`${e.message} Send holder "${holder}".`);
    }
    return failOf(e);
  }
}

export async function conversationStatus(
  principal: VerifiedToken,
  args: {
    conversation_id: string;
    status: "open" | "pending" | "resolved";
    dry_run?: boolean;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  const target = `conversation:${id}`;
  try {
    const current = await getConversationDetail(ctx, id, base);
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "status",
        target,
        currentStatus: current.status,
        newStatus: args.status,
        note: "Sets the conversation status in Chatwoot.",
      });
    }
    await setConversationStatus(ctx, id, args.status, {}, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

export async function conversationReengage(
  principal: VerifiedToken,
  args: { conversation_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  const target = `conversation:${id}`;
  try {
    const current = await getConversationDetail(ctx, id, base);
    if (args.dry_run !== false) {
      // NOTE: the core's own refusal past the existence check: an inbox with no agent bound has
      // nothing to run the turn.
      await assertConversationReengageable(ctx, id, base);
      return ok({
        dryRun: true,
        action: "reengage",
        target,
        currentStatus: current.status,
        note: "Runs the agent on the unanswered tail and may SEND a proactive message to the customer (not reversible). Calls the model + Chatwoot.",
      });
    }
    const result = await reengageConversation(ctx, id, {}, base);
    return ok({
      dryRun: false,
      applied: true,
      target,
      outcome: result.outcome,
    });
  } catch (e) {
    return failOf(e);
  }
}

// The conversation page's test of a decisions agent: paid, so behind the write scope, and nothing
// is written (modules/decisions/try.ts).
export async function conversationDecisionsTest(
  principal: VerifiedToken,
  args: { conversation_id: string; agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const conversationId = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof conversationId !== "bigint") return conversationId;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  try {
    return ok({
      tick: await tryDecisionsAgent(ctx, agentId, conversationId, {}, base),
    });
  } catch (e) {
    return failOf(e);
  }
}
