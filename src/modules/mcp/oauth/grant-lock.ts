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

// The client row, read in share mode: deleting a client locks it for update, so a refresh holding it
// finishes before the delete revokes, and one arriving after the delete finds nothing to lock.
export async function lockClientShared(
  db: LockDb,
  clientId: string,
): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM mcp_oauth_clients WHERE client_id = ${clientId} FOR SHARE`;
}
