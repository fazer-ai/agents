import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { requireTenant } from "@/modules/agents/service";
import { auditMutation } from "@/modules/audit/service";
import {
  armHeldByAgent,
  countHeldByAgent,
  countHeldMoves,
  inboxResponder,
} from "./held";

// What a change will do to the conversations in progress, said before it is made: the console, REST and
// the MCP previews all read this. The number comes from the same definition the pass uses (./held.ts),
// over our mirror, so it is the count at this moment and not a promise about the next one.
export interface HeldPreview {
  count: number;
  // "team": opened for people. "agent": taken over by the inbox's agent. "none": the change moves nobody.
  goesTo: "team" | "agent" | "none";
  // Of an agent that also holds conversations in an inbox another one answers now: how many go there,
  // besides `count`.
  toAgent?: number;
  // These conversations are being moved already.
  underway?: true;
}

async function heldByAgent(
  db: ScopedDb,
  agentId: bigint,
): Promise<HeldPreview> {
  const { team, agent, underway } = await countHeldByAgent(db, agentId);
  return {
    ...(team === 0 && agent > 0
      ? { count: agent, goesTo: "agent" as const }
      : {
          count: team,
          goesTo: "team" as const,
          ...(agent > 0 ? { toAgent: agent } : {}),
        }),
    ...(underway ? { underway: true as const } : {}),
  };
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
    return heldByAgent(db, agentId);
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
      select: {
        id: true,
        agentId: true,
        chatwootInstanceId: true,
        instance: { select: { disconnectedAt: true } },
      },
    });
    if (!inbox)
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    const next = await inboxResponder(db, { ...inbox, agentId: nextAgentId });
    if (nextAgentId !== null && next === null)
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    if (inbox.agentId === nextAgentId || inbox.instance.disconnectedAt !== null)
      return { count: 0, goesTo: "none" };
    return countHeldMoves(db, inbox, next);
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
    const held = await heldByAgent(db, agentId);
    if (held.count > 0) {
      await armHeldByAgent(db, { tenantId, agentId });
      await auditMutation(db, ctx, {
        action: "agent.release_conversations",
        target: `agent:${agentId}`,
        after: { count: held.count + (held.toAgent ?? 0) },
      });
    }
    return held;
  });
}
