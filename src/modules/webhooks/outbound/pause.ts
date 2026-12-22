import type { ScopedDb } from "@/lib/tenancy";

// The pause of a subscription whose receiver keeps refusing its credential (docs/api-and-fleet.md,
// "Pause after refused credentials"). A leaf module: the vault resumes the subscriptions that read a
// credential whose value changed, and the subscriptions service imports the vault.

export const AUTH_REFUSALS_TO_PAUSE = 5;
export const AUTH_PAUSE_MS = 15 * 60_000;

export function isAuthRefusal(status: number): boolean {
  return status === 401 || status === 403;
}

// The end of a pause still running, for a read. One already over reads as none.
export function pausedUntilNow(until: Date | null): Date | null {
  return until && until.getTime() > Date.now() ? until : null;
}

// Ends the pause and starts the count over. `auth_epoch` moves even when nothing was counted: a
// request already out with the old credential must not count against the new one.
export async function resumeSubscription(
  db: ScopedDb,
  id: bigint,
): Promise<void> {
  await db.$executeRaw`
    UPDATE webhook_subscriptions
    SET auth_refusals = 0, paused_until = NULL, auth_epoch = auth_epoch + 1
    WHERE id = ${id}
  `;
}

// The same, for every subscription of the tenant that signs with this vault reference or sends it in
// a header.
export async function resumeSubscriptionsUsing(
  db: ScopedDb,
  vaultRef: string,
): Promise<void> {
  const inHeader = JSON.stringify([{ secretRef: vaultRef }]);
  await db.$executeRaw`
    UPDATE webhook_subscriptions
    SET auth_refusals = 0, paused_until = NULL, auth_epoch = auth_epoch + 1
    WHERE secret_ref = ${vaultRef} OR headers @> ${inHeader}::jsonb
  `;
}
