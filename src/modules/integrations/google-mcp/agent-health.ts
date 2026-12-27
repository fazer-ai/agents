import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import basePrisma from "@/api/lib/prisma";
import { NotFoundError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { MCP_CALENDAR_TYPE } from "@/modules/integrations/google-calendar-paths";
import type { GoogleOAuthCredential } from "@/modules/vault/google-oauth";
import { readVaultRefId } from "@/modules/vault/service";
import {
  type ApprovableTool,
  approvalExpiry,
  approvalState,
  granteeOf,
  readApprovals,
} from "./approval-store";
import {
  type GoogleCredentialProblem,
  problemWindowStart,
  readGoogleCredentialIssues,
} from "./usage";

// The Google Calendar integrations granted to one agent whose credential Google currently refuses,
// from the calls this deployment recorded (usage.ts). Config health and the editor's warning panel
// read it: configuration alone cannot see a missing AI agent flag or a Workspace policy, since both
// only show up as Google's answer to a call. Calendar only, because it is the one product that goes
// through Google's MCP server, where those refusals happen.

const GOOGLE_CATALOG_TYPES = [MCP_CALENDAR_TYPE];

// The agent's tools that stop when Google holds the tool a person approved.
const TOOLS_NEEDING: Record<ApprovableTool, string[]> = {
  create_event: ["calendar_create_event"],
  update_event: [
    "calendar_update_event",
    "calendar_cancel_event",
    "calendar_confirm_appointment",
  ],
};

// "approval_refused": Google held a call after a person approved it for good. "approval_expiring"
// and "approval_expired" go by our estimate of when the permission lapses.
export type AgentGoogleProblem =
  | GoogleCredentialProblem
  | "approval_refused"
  | "approval_expiring"
  | "approval_expired";

interface ApprovalProblem {
  tool: ApprovableTool;
  // null: refused so soon after the click that nothing can be said yet. "agent_policy": refused with
  // nothing approved.
  problem:
    | "agent_policy"
    | "approval_refused"
    | "approval_expiring"
    | "approval_expired"
    | null;
  at: Date;
  // null with nothing approved.
  expiresAt: Date | null;
}

// What stands about the approvals of the account connected right now, one per tool.
async function readApprovalProblems(
  db: ScopedDb,
  entry: { id: bigint; secret: string },
  now: Date,
): Promise<ApprovalProblem[]> {
  let cred: GoogleOAuthCredential;
  try {
    cred = decryptJson<GoogleOAuthCredential>(entry.secret);
  } catch {
    // NOTE: An unreadable credential is its own issue in config health; here it has no account.
    return [];
  }
  const approvals = await readApprovals(db, entry.id, granteeOf(cred));
  return (Object.keys(TOOLS_NEEDING) as ApprovableTool[]).flatMap(
    (tool): ApprovalProblem[] => {
      const kept = approvals.get(tool);
      // An old refusal with no call since stops counting, as the credential's own does (usage.ts).
      const row =
        kept?.lastRefusedAt && kept.lastRefusedAt < problemWindowStart(now)
          ? { ...kept, lastRefusedAt: null }
          : kept;
      const state = approvalState(row, now);
      if (
        !row ||
        state === "none" ||
        state === "approved" ||
        state === "outlasted"
      )
        return [];
      const refusedAt = row.lastRefusedAt ?? now;
      // The credential's own write warning ends with any accepted change, and this tool may still be
      // refused by then.
      if (!row.approvedAt)
        return [
          {
            tool,
            problem: "agent_policy",
            at: refusedAt,
            expiresAt: null,
          },
        ];
      return [
        {
          tool,
          problem:
            state === "unconfirmed" || state === "held"
              ? null
              : (`approval_${state}` as const),
          at: state === "refused" ? refusedAt : row.approvedAt,
          expiresAt: approvalExpiry(row.approvedAt),
        },
      ];
    },
  );
}

export interface AgentGoogleCredentialIssue {
  integrationName: string;
  catalogType: string;
  vaultId: string;
  credentialName: string;
  problem: AgentGoogleProblem;
  at: string;
  // For "approval_expiring" and "approval_expired": the estimated date.
  expiresAt?: string;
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
    return vaultEntryId === null
      ? []
      : [{ ...inst, vaultEntryId, enabledTools: r.enabledTools }];
  });
  if (granted.length === 0) return [];
  const ids = [...new Set(granted.map((g) => g.vaultEntryId))];
  const [issues, entries] = await Promise.all([
    readGoogleCredentialIssues(db, tenantId, ids, now),
    db.vaultEntry.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, kind: true, secret: true },
    }),
  ]);
  const names = new Map(entries.map((e) => [e.id, e.name]));
  const approvals = new Map<bigint, ApprovalProblem[]>();
  // NOTE: An integration can point at a credential of another kind, whose secret is not an account.
  for (const e of entries.filter((e) => e.kind === "google_oauth"))
    approvals.set(e.id, await readApprovalProblems(db, e, now));
  return granted.flatMap((g) => {
    const about = {
      integrationName: g.name,
      catalogType: g.catalogType,
      vaultId: String(g.vaultEntryId),
      credentialName: names.get(g.vaultEntryId) ?? "",
    };
    const issue = issues.find((i) => i.vaultEntryId === g.vaultEntryId);
    // While every call is refused, nothing can be said about an approval.
    if (issue && issue.problem !== "agent_policy")
      return [{ ...about, problem: issue.problem, at: issue.at.toISOString() }];
    const own = (approvals.get(g.vaultEntryId) ?? []).filter((a) =>
      TOOLS_NEEDING[a.tool].some((t) => g.enabledTools.includes(t)),
    );
    const refused = own.find((a) => a.problem === "approval_refused");
    if (refused)
      return [
        {
          ...about,
          problem: "approval_refused" as const,
          at: refused.at.toISOString(),
        },
      ];
    const out: AgentGoogleCredentialIssue[] = [];
    const writes = own.some((a) => a.problem === null) ? undefined : issue;
    const held = writes ?? own.find((a) => a.problem === "agent_policy");
    if (held)
      out.push({
        ...about,
        problem: "agent_policy",
        at: held.at.toISOString(),
      });
    // The one that lapses first speaks for the credential.
    const [lapsing] = own
      .flatMap(({ problem, at, expiresAt }) =>
        expiresAt &&
        (problem === "approval_expiring" || problem === "approval_expired")
          ? [{ problem, at, expiresAt }]
          : [],
      )
      .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
    if (lapsing)
      out.push({
        ...about,
        problem: lapsing.problem,
        at: lapsing.at.toISOString(),
        expiresAt: lapsing.expiresAt.toISOString(),
      });
    return out;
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
