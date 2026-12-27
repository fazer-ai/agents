import type { PrismaClient } from "@/../generated/prisma/client";

type LockDb = Pick<PrismaClient, "$queryRaw">;

// The lock every write that issues or revokes codes or tokens of one user on one client takes,
// inside its transaction and held to its commit. A client delete covers every user, so it locks the
// client row instead (`lockClientShared`). An exchange or a refresh issues its tokens in a transaction, and under READ
// COMMITTED a revocation that ran beside it would miss the rows it had not yet committed: holding the
// same lock, the revocation starts after the commit and its statements see them. Transaction-scoped,
// so a rollback or a dropped connection lets go of it.
export async function lockGrant(
  db: LockDb,
  clientId: string,
  userId: bigint,
): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(
    hashtext('mcp-oauth-grant'), hashtext(${clientId} || ':' || ${String(userId)}))`;
}

// The approval row of the user on the client, read in share mode: a disconnect deletes it first, so
// one that takes no grant lock (the previous image during a rolling upgrade) still waits for an
// exchange or a refresh in flight to commit before it revokes, and then sees what that one issued.
export async function lockApprovalShared(
  db: LockDb,
  clientId: string,
  userId: bigint,
): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM mcp_oauth_client_approvals
     WHERE client_id = ${clientId} AND user_id = ${userId} FOR SHARE`;
}

// The client row, read in share mode and before the grant lock: deleting a client locks it for
// update, so an exchange or a refresh holding it finishes before the delete revokes, and a revocation
// holding it never crosses the delete over the same token rows. False when there is no such client:
// an exchange or a refresh arriving after the delete must stop there, since the delete revoked only
// the tokens it could see.
export async function lockClientShared(
  db: LockDb,
  clientId: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM mcp_oauth_clients WHERE client_id = ${clientId} FOR SHARE`;
  return rows.length > 0;
}
