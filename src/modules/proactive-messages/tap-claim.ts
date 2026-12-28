import {
  claimingProcessId,
  LEASE_TTL_MS,
  processLeaseId,
} from "@/lib/process-lease";
import type { ScopedDb } from "@/lib/tenancy";

// Who is running a tap's action (docs/proactive-messages.md, "A tap cut short"). The row names the
// process (`claimedBy`, its lease) and the instant it took it (`claimedAt`). A process that is gone never
// finishes the row, and then the recovery of the message, or a later tap on the same button, takes it.

// The taps this process is on, by tapped message, kept on globalThis so `bun --hot` does not forget one
// under way. Counted, and taken before the row is written: the row is visible to another tap before the
// run that wrote it gets to say so.
const KEY = Symbol.for("fazerai.runningTaps");

interface TappedMessage {
  chatwootInstanceId: bigint;
  chatwootMessageId: number;
}

function held(): Map<string, number> {
  const g = globalThis as unknown as Record<symbol, Map<string, number>>;
  g[KEY] ??= new Map();
  return g[KEY];
}

const keyOf = (m: TappedMessage): string =>
  `${m.chatwootInstanceId}:${m.chatwootMessageId}`;

// Answers the release, which counts once however often it is called.
export function holdTap(m: TappedMessage): () => void {
  const key = keyOf(m);
  held().set(key, (held().get(key) ?? 0) + 1);
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    const left = (held().get(key) ?? 1) - 1;
    if (left > 0) held().set(key, left);
    else held().delete(key);
  };
}

// No run lasts this long (the retry's window is minutes), whatever its claim says.
const ABANDONED_AFTER_MS = 30 * 60 * 1000;

export interface ClaimedTap extends TappedMessage {
  id: bigint;
  outcome: string;
  claimedBy: string | null;
  claimedAt: Date | null;
  createdAt: Date;
}

export const CLAIMED_TAP_SELECT = {
  id: true,
  chatwootInstanceId: true,
  chatwootMessageId: true,
  outcome: true,
  claimedBy: true,
  claimedAt: true,
  createdAt: true,
} as const;

// Whether a row still `running` has nobody left to finish it.
export async function tapAbandoned(
  db: ScopedDb,
  row: ClaimedTap,
  // The delivery asking, which is not a sign that somebody else is on it.
  askingDeliveryId?: bigint | null,
): Promise<boolean> {
  if (row.outcome !== "running" || held().has(keyOf(row))) return false;
  const since = (row.claimedAt ?? row.createdAt).getTime();
  if (Date.now() - since >= ABANDONED_AFTER_MS) return true;
  if (row.claimedBy !== null) {
    // This process's own run, and it is not under way: it ended without writing the row.
    if (row.claimedBy === processLeaseId()) return true;
    const live = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM process_leases
       WHERE id = ${row.claimedBy}::uuid
         AND heartbeat_at > now() - make_interval(secs => ${LEASE_TTL_MS / 1000})`;
    return live.length === 0;
  }
  // No process named: an earlier release's row, or one taken while the lease was not fresh. Its delivery
  // tells, since the ledger is settled on its own evidence.
  const deliveries = await db.chatwootWebhookDelivery.findMany({
    where: {
      chatwootInstanceId: row.chatwootInstanceId,
      inboundMessageId: row.chatwootMessageId,
      event: "message_created",
      OR: [{ routeObserved: false }, { routeObserved: null }],
    },
    select: { id: true, status: true },
  });
  return (
    deliveries.length > 0 &&
    !deliveries.some(
      (d) =>
        d.id !== askingDeliveryId &&
        (d.status === "PENDING" || d.status === "PROCESSING"),
    )
  );
}

export function newTapClaim(): { claimedBy: string | null; claimedAt: Date } {
  return { claimedBy: claimingProcessId(), claimedAt: new Date() };
}

// Takes an abandoned row, or one whose run gave way to another option, or null when another process took
// it first. The new instant is always after the
// old one, which is what tells the two runs apart.
export async function takeOverTap(
  db: ScopedDb,
  row: ClaimedTap,
): Promise<Date | null> {
  const claim = newTapClaim();
  if (row.claimedAt !== null && claim.claimedAt <= row.claimedAt)
    claim.claimedAt = new Date(row.claimedAt.getTime() + 1);
  const { count } = await db.proactiveTap.updateMany({
    where: { id: row.id, outcome: row.outcome, claimedAt: row.claimedAt },
    data: { ...claim, outcome: "running", finishedAt: null },
  });
  return count === 1 ? claim.claimedAt : null;
}
