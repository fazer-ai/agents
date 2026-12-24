import type { PrismaClient } from "@/../generated/prisma/client";

type LockDb = Pick<PrismaClient, "$queryRaw">;

// The lock every write that issues or revokes tokens of one user on one client takes first, inside
// its transaction and held to its commit. A refresh mints its tokens in a transaction, and under READ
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
// one that takes no grant lock (the previous image during a rolling upgrade) still waits for a
// refresh in flight to commit before it revokes, and then sees what that refresh issued.
export async function lockApprovalShared(
  db: LockDb,
  clientId: string,
  userId: bigint,
): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM mcp_oauth_client_approvals
     WHERE client_id = ${clientId} AND user_id = ${userId} FOR SHARE`;
}

// The client row, read in share mode: deleting a client locks it for update, so a refresh holding it
// finishes before the delete revokes. False when there is no such client: one arriving after the
// delete must stop there, since the delete revoked only the tokens it could see.
export async function lockClientShared(
  db: LockDb,
  clientId: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM mcp_oauth_clients WHERE client_id = ${clientId} FOR SHARE`;
  return rows.length > 0;
}
