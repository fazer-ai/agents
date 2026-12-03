// What a conversation-keyed fallback turn does at one of its stand-down points, before its setup and
// again after it, from what the reads there found. The runtime makes the reads and applies the
// verdict. See docs/graph.md, "Ownership".

export interface FallbackStandDownReads {
  // `stillWanted` said no: a `/reset` or a newer burst retired the run.
  withdrawn: boolean;
  // A person owns the conversation after the turn waited. Not asked once the run was withdrawn.
  takenOver: boolean;
  // The reply claim read found the burst already answered, by another reply or by a dispensal whose
  // messages the thread holds. The claim read reports the loss itself.
  claimLost: boolean;
}

export type FallbackStandDownVerdict =
  | "go-on"
  | "superseded"
  | "stale"
  | "taken-over-unread";

export function fallbackStandDown(
  r: FallbackStandDownReads,
): FallbackStandDownVerdict {
  // A duplicate of an answered message settles as that duplicate, whatever else stood it down, so the
  // webhook settles its own delivery and not the one that answered, as on main, where the claim was
  // the only read ahead of the invoke.
  if (r.claimLost) return "superseded";
  if (r.withdrawn) return "stale";
  if (r.takenOver) return "taken-over-unread";
  return "go-on";
}
