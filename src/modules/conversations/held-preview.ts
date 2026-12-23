import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { normalizeAgentMode } from "@/modules/agents/mode";
import { requireTenant } from "@/modules/agents/service";
import { auditMutation } from "@/modules/audit/service";
import {
  armHeldByAgent,
  countHeldByAgent,
  countHeldInInbox,
  heldWhere,
  inboxResponder,
  ourBotIds,
} from "./held";

// What a change will do to the conversations in progress, said before it is made: the console, REST and
// the MCP previews all read this. The number comes from the same definition the pass uses (./held.ts),
// over our mirror, so it is the count at this moment and not a promise about the next one.
export interface HeldPreview {
  count: number;
  // "team": opened for people. "agent": taken over by the inbox's new agent. "none": the change moves
  // nobody.
  goesTo: "team" | "agent" | "none";
}

// Switching an agent off, or deleting it.
export async function previewAgentStop(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<HeldPreview> {
  return runScopedOn(base, ctx, async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    return { count: await countHeldByAgent(db, agentId), goesTo: "team" };
  });
}

// Binding another agent to an inbox, or none (null).
export async function previewInboxChange(
  ctx: TenantContext,
  inboxId: bigint,
  nextAgentId: bigint | null,
  base: PrismaClient = basePrisma,
): Promise<HeldPreview> {
  return runScopedOn(base, ctx, async (db) => {
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: { id: true, agentId: true, chatwootInstanceId: true },
    });
    if (!inbox)
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    if (inbox.agentId === nextAgentId) return { count: 0, goesTo: "none" };
    const next = await inboxResponder(db, { ...inbox, agentId: nextAgentId });
    if (nextAgentId !== null && next === null)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    if (!next?.enabled)
      return { count: await countHeldInInbox(db, inbox), goesTo: "team" };
    if (normalizeAgentMode(next.mode) === "production")
      return { count: await countHeldInInbox(db, inbox), goesTo: "agent" };
    // An agent on in test or monitoring answers none of them, and takes no conversation from a bot: only
    // what the previous one was holding goes to the team.
    const bots = await ourBotIds(db, inbox.chatwootInstanceId);
    if (next.botId !== null) bots.delete(next.botId);
    return {
      count: await db.conversation.count({
        where: {
          ...heldWhere([inboxId], bots),
          assigneeType: "AgentBot",
        },
      }),
      goesTo: "team",
    };
  });
}

// Opens for the team what an agent that is ALREADY off is still holding: the conversations it kept from
// before switching it off released them by itself. Asked by a person, with the number on the screen.
export async function releaseStoppedAgent(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<HeldPreview> {
  const tenantId = requireTenant(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { enabled: true },
    });
    if (!agent)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    if (agent.enabled)
      throw new ConflictError(
        "this agent is on, so its conversations are its own to answer",
        "errors.agentStillOn",
      );
    const count = await countHeldByAgent(db, agentId);
    if (count > 0) {
      await armHeldByAgent(db, { tenantId, agentId });
      await auditMutation(db, ctx, {
        action: "agent.release_conversations",
        target: `agent:${agentId}`,
        after: { count },
      });
    }
    return { count, goesTo: "team" };
  });
}
