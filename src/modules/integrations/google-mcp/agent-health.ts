import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { NotFoundError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { readVaultRefId } from "@/modules/vault/service";
import {
  type GoogleCredentialProblem,
  readGoogleCredentialIssues,
} from "./usage";

// The Google Calendar integrations granted to one agent whose credential Google currently refuses,
// from the calls this deployment recorded (usage.ts). Config health and the editor's warning panel
// read it: configuration alone cannot see a missing AI agent flag or a Workspace policy, since both
// only show up as Google's answer to a call. Calendar only, because it is the one product that goes
// through Google's MCP server, where those refusals happen.

const GOOGLE_CATALOG_TYPES = ["GOOGLE_CALENDAR"];

export interface AgentGoogleCredentialIssue {
  integrationName: string;
  catalogType: string;
  vaultId: string;
  credentialName: string;
  problem: GoogleCredentialProblem;
  at: string;
}

export async function readAgentGoogleIssuesOn(
  db: ScopedDb,
  tenantId: bigint,
  agentId: bigint,
  now: Date = new Date(),
): Promise<AgentGoogleCredentialIssue[]> {
  const rows = await db.agentToolSelection.findMany({
    where: { agentId, source: "INTEGRATION" },
    select: {
      enabledTools: true,
      integrationInstance: {
        select: {
          name: true,
          catalogType: true,
          enabled: true,
          credentialRef: true,
        },
      },
    },
  });
  const granted = rows.flatMap((r) => {
    const inst = r.integrationInstance;
    if (
      !inst?.enabled ||
      !inst.credentialRef ||
      r.enabledTools.length === 0 ||
      !GOOGLE_CATALOG_TYPES.includes(inst.catalogType)
    )
      return [];
    const vaultEntryId = readVaultRefId(inst.credentialRef);
    return vaultEntryId === null ? [] : [{ ...inst, vaultEntryId }];
  });
  if (granted.length === 0) return [];
  const ids = [...new Set(granted.map((g) => g.vaultEntryId))];
  const [issues, entries] = await Promise.all([
    readGoogleCredentialIssues(db, tenantId, ids, now),
    db.vaultEntry.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    }),
  ]);
  const names = new Map(entries.map((e) => [e.id, e.name]));
  return granted.flatMap((g) => {
    const issue = issues.find((i) => i.vaultEntryId === g.vaultEntryId);
    if (!issue) return [];
    return [
      {
        integrationName: g.name,
        catalogType: g.catalogType,
        vaultId: String(g.vaultEntryId),
        credentialName: names.get(g.vaultEntryId) ?? "",
        problem: issue.problem,
        at: issue.at.toISOString(),
      },
    ];
  });
}

// The same, for the REST route: 404 for an agent this tenant does not have.
export async function readAgentGoogleIssues(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<AgentGoogleCredentialIssue[]> {
  const tenantId = ctx.tenantId;
  if (tenantId == null)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
  return runScopedOn(base, ctx, async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent) {
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    }
    return readAgentGoogleIssuesOn(db, tenantId, agentId);
  });
}
