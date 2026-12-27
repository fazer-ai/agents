import type { PrismaClient, UserRole } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import {
  asPrincipalOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { roleIn } from "@/lib/tenancy/role-in";
import { auditMutationOn } from "@/modules/audit/service";
import { endCodes } from "@/modules/mcp/oauth/grant";
import { lockClientShared, lockGrant } from "@/modules/mcp/oauth/grant-lock";

// Self-service view of a user's OWN MCP connections (the apps they approved via OAuth) and the
// ability to disconnect them. The mcp_oauth_* tables are GLOBAL (no RLS), so every query runs on the
// base client and is fenced MANUALLY by userId — a user can only ever see or affect their own rows.
// Admin-wide management (every user, every client) lives in oauth/admin.ts (SUPER_ADMIN-only, Full);
// this surface is available to every authenticated role.

export interface MyConnectionDto {
  clientId: string;
  clientName: string;
  scopes: string[];
  // true = trusted client promoted by an admin (skips the consent screen).
  firstParty: boolean;
  // true = self-registered via DCR and not promoted to trusted → shown as "unverified" in the UI.
  unverified: boolean;
  // count of the caller's live (not revoked, not expired) access tokens for this client.
  activeTokenCount: number;
  connectedAt: Date;
  updatedAt: Date;
}

// Lists the caller's remembered approvals (one per connected app), enriched with the client name,
// trust/provenance flags and a live-token count. Ordered newest first.
export async function listMyConnections(
  userId: bigint,
  base: PrismaClient = basePrisma,
): Promise<MyConnectionDto[]> {
  const approvals = await base.mcpOAuthClientApproval.findMany({
    where: { userId },
    orderBy: { id: "desc" },
  });
  if (approvals.length === 0) return [];
  const clientIds = [...new Set(approvals.map((a) => a.clientId))];
  const [clients, activeTokens] = await Promise.all([
    base.mcpOAuthClient.findMany({
      where: { clientId: { in: clientIds } },
      select: {
        clientId: true,
        name: true,
        firstParty: true,
        dynamicallyRegistered: true,
      },
    }),
    base.mcpOAuthAccessToken.findMany({
      where: {
        userId,
        clientId: { in: clientIds },
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { clientId: true },
    }),
  ]);
  const byClient = new Map(clients.map((c) => [c.clientId, c]));
  const activeCount = new Map<string, number>();
  for (const tk of activeTokens) {
    activeCount.set(tk.clientId, (activeCount.get(tk.clientId) ?? 0) + 1);
  }
  return approvals.map((a) => {
    const c = byClient.get(a.clientId);
    const firstParty = c?.firstParty ?? false;
    return {
      clientId: a.clientId,
      clientName: c?.name ?? a.clientId,
      scopes: a.scopes,
      firstParty,
      unverified: (c?.dynamicallyRegistered ?? false) && !firstParty,
      activeTokenCount: activeCount.get(a.clientId) ?? 0,
      connectedAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  });
}

export interface DisconnectResult {
  removedApproval: boolean;
  revokedAccessTokens: number;
  revokedRefreshTokens: number;
}

// Disconnects an app for THIS user: forgets the remembered approval (so the next /authorize prompts
// again) AND revokes the user's live access + refresh tokens for that client (so existing sessions
// die now, not only future consent), AND ends the codes not exchanged yet (`endCodes`). Idempotent and
// strictly userId-scoped: calling it for a client another user connected has no effect on that user.
export async function disconnectClient(
  ctx: TenantContext & { userId: bigint },
  clientId: string,
  base: PrismaClient = basePrisma,
): Promise<DisconnectResult> {
  const userId = ctx.userId;
  return asPrincipalOn(base, ctx, async (db) => {
    await lockClientShared(db, clientId);
    await lockGrant(db, clientId, userId);
    const now = new Date();
    const approval = await db.mcpOAuthClientApproval.deleteMany({
      where: { userId, clientId },
    });
    // The tenant of every grant this revokes, and whether it was still live: the trails the
    // disconnect is filed under, each with its own tenant's counts.
    const access = await db.mcpOAuthAccessToken.updateManyAndReturn({
      where: { userId, clientId, revokedAt: null },
      data: { revokedAt: now },
      select: { tenantId: true, expiresAt: true, role: true },
    });
    const refresh = await db.mcpOAuthRefreshToken.updateManyAndReturn({
      where: { userId, clientId, revokedAt: null },
      data: { revokedAt: now },
      select: { tenantId: true, expiresAt: true },
    });
    const codes = await endCodes(db, { clientId, userId });
    // NOTE: Recorded only when something actually went. The route is idempotent and the console
    // offers it on a connection that may already be gone, so an unconditional row would append one
    // per click.
    if (
      approval.count > 0 ||
      access.length > 0 ||
      refresh.length > 0 ||
      codes.length > 0
    ) {
      const live = (t: { expiresAt: Date }) => t.expiresAt > now;
      const trails = await disconnectTrails(db, ctx, [
        ...access.filter(live),
        ...refresh.filter(live),
        ...codes,
      ]);
      const inTrail =
        (trail: bigint | null) => (t: { tenantId: bigint | null }) =>
          t.tenantId === trail;
      for (const trail of trails) {
        await auditInTrail(db, ctx, trail, {
          action: "mcp_client.disconnect",
          target: `client:${clientId}`,
          after: {
            clientId,
            removedApproval: approval.count > 0,
            revokedAccessTokens: access.filter(inTrail(trail)).length,
            revokedRefreshTokens: refresh.filter(inTrail(trail)).length,
            endedCodes: codes.filter(inTrail(trail)).length,
          },
        });
      }
    }
    return {
      removedApproval: approval.count > 0,
      revokedAccessTokens: access.length,
      revokedRefreshTokens: refresh.length,
    };
  });
}

// The trails a disconnect is filed under: every tenant the connection had a live (unexpired) grant
// in, since the disconnect cut access there. A fleet grant (no tenant) is filed under the fleet trail,
// which only a SUPER_ADMIN writes. Each row counts only the tokens of its own tenant, so a tenant's
// trail never shows another tenant's grants. With no live grant (only the remembered approval went,
// or what was revoked had already expired) the row joins the ACTOR's own trail, and `ctx.tenantId` is
// not that for the one principal who has none: a SUPER_ADMIN carries whichever tenant the console had
// selected, so keyed on it, a fleet admin disconnecting their own app would be filed under a tenant
// that had nothing to do with it.
async function disconnectTrails(
  db: ScopedDb,
  ctx: TenantContext & { userId: bigint },
  grants: { tenantId: bigint | null; role?: UserRole }[],
): Promise<(bigint | null)[]> {
  // Only a fleet transaction can write the fleet trail.
  const fleet = ctx.role === "SUPER_ADMIN";
  // A grant reaches a tenant only while it still authorizes there, which is what the token paths
  // check: the OWNER's current role there (`roleIn`), and for an access token that it is still the
  // role it was issued under. The caller's role is not the owner's: an API key keeps a fixed role
  // after its creator is demoted or leaves, so it never stands in for this check. A tenant the person
  // has left keeps unexpired rows that no longer work, and filing the disconnect there would show
  // that tenant's admins a connection it never had.
  const roles = new Map<string, UserRole | null>();
  const reached = new Map<string, bigint | null>();
  for (const { tenantId, role } of grants) {
    if (tenantId === null && !fleet) continue;
    const key = String(tenantId);
    if (!roles.has(key)) roles.set(key, await roleIn(db, ctx.userId, tenantId));
    const current = roles.get(key);
    if (current === null || current === undefined) continue;
    if (role !== undefined && role !== current) continue;
    reached.set(key, tenantId);
  }
  if (reached.size > 0) return [...reached.values()];
  return [fleet ? null : ctx.tenantId];
}

// A person's transaction is scoped to the tenant they acted in, and the audit trail is under RLS on
// `app.tenant_id`. A row for another tenant the connection reached is written with the scope moved to
// that tenant for the one statement, then moved back, in the same transaction, so the revocation and
// every row commit or roll back together. A SUPER_ADMIN's transaction runs as the fleet role and
// writes any trail as it is.
async function auditInTrail(
  db: ScopedDb,
  ctx: TenantContext,
  trail: bigint | null,
  entry: Parameters<typeof auditMutationOn>[3],
): Promise<void> {
  if (ctx.role === "SUPER_ADMIN" || trail === ctx.tenantId || trail === null) {
    await auditMutationOn(db, ctx, trail, entry);
    return;
  }
  await db.$executeRaw`SELECT set_config('app.tenant_id', ${String(trail)}, true)`;
  await auditMutationOn(db, ctx, trail, entry);
  // NOTE: restored only after the insert succeeded. A failed insert aborts the transaction, a
  // `set_config` there would fail too and hide the original error, and the rollback resets the
  // transaction-local setting anyway.
  await db.$executeRaw`SELECT set_config('app.tenant_id', ${String(ctx.tenantId)}, true)`;
}
