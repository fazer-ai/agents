import { readHandoffConfig } from "@/modules/handoff/settings";
import type { HandoffUiState } from "./types";

// Split the editor's "agent:<id>" | "team:<id>" | "" target back into the stored handoff shape. Only
// "pinned" carries a concrete target; the other modes null both out. Mirrors readBehaviorState's
// inverse (which packs targetAgentId/targetTeamId into `target`).
export function serializeHandoff(h: HandoffUiState): {
  mode: string;
  targetAgentId: number | null;
  targetTeamId: number | null;
  targetInstanceId: number | null;
  instructions: string | null;
  destinationsInstanceId: number | null;
  destinations: Array<{
    kind: "agent" | "team";
    id: number;
    name: string;
    description: string | null;
    isDefault: boolean;
  }>;
} {
  const [kind, idStr] = h.target.split(":");
  const id = Number(idStr);
  const destinations = h.mode === "agent_choice" ? h.destinations : [];
  return {
    mode: h.mode,
    targetAgentId:
      h.mode === "pinned" && kind === "agent" && id > 0 ? id : null,
    targetTeamId: h.mode === "pinned" && kind === "team" && id > 0 ? id : null,
    // NOTE: The account the target was picked from (account-scoped), so the runtime can validate it.
    targetInstanceId: h.mode === "pinned" ? h.targetInstanceId : null,
    destinationsInstanceId:
      destinations.length > 0 ? h.destinationsInstanceId : null,
    instructions: h.instructions.trim() || null,
    destinations: destinations.map((d) => ({
      kind: d.kind,
      id: d.id,
      name: d.name,
      description: d.description.trim() || null,
      isDefault: d.isDefault,
    })),
  };
}

// The saved list as the runtime reads it (a dropped item is not shown as if it would be used), only
// in the mode that uses it, with the account it was saved for.
export function handoffDestinationsState(
  ho: Record<string, unknown>,
): Pick<HandoffUiState, "destinations" | "destinationsInstanceId"> {
  const hc = readHandoffConfig({ handoff: ho });
  if (hc.mode !== "agent_choice" || hc.destinations.length === 0)
    return { destinations: [], destinationsInstanceId: null };
  return {
    destinations: hc.destinations.map((d) => ({
      ...d,
      description: d.description ?? "",
    })),
    destinationsInstanceId: hc.destinationsInstanceId,
  };
}
