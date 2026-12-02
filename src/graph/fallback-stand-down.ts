// What a conversation-keyed fallback turn does at one of its stand-down points, before its setup and
// again after it, from what the reads there found. The runtime makes the reads in this order (the
// withdrawal, the ownership when it was not withdrawn, the thread when it would go on, then the reply
// claim) and applies the verdict. See docs/graph.md, "Ownership".

export interface FallbackStandDownReads {
  // `stillWanted` said no: a `/reset` or a newer burst retired the run.
  withdrawn: boolean;
  // A person owns the conversation after the turn waited. Not asked once the run was withdrawn.
  takenOver: boolean;
  // The reply claim read found the burst already answered, by another reply or by a dispensal whose
  // messages the thread holds. A loss reported here is reported once, by the caller.
  claimLost: boolean;
  // A thread read the turn needed failed: the one ahead of the claim on a turn that goes on, or the
  // one a dispensal needs as evidence. Never taken for a thread that holds nothing.
  threadReadFailed: boolean;
}

export type FallbackStandDownVerdict =
  | "go-on"
  | "superseded"
  | "stale"
  | "taken-over-unread"
  | "retry";

export function fallbackStandDown(
  r: FallbackStandDownReads,
): FallbackStandDownVerdict {
  // A duplicate of an answered message settles as that duplicate, whatever else stood it down, so the
  // webhook settles its own delivery and not the one that answered.
  if (r.claimLost) return "superseded";
  // A read the decision needed and could not make: the turn fails and the message is retried, as a
  // failed thread read always did, rather than deciding on words it did not see.
  if (r.threadReadFailed) return "retry";
  if (r.withdrawn) return "stale";
  if (r.takenOver) return "taken-over-unread";
  return "go-on";
}
