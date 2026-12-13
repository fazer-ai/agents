import { clipText } from "@/lib/text";
// Per-agent handoff targeting, read from `agent.settings.handoff`. Controls WHO receives the
// conversation when the `handoff_to_human` native tool fires (the summary-note behavior stays on the
// `Agent.transferWithSummary` column):
//   * "route"        → just set the conversation to open; Chatwoot's inbox routing assigns whoever
//                      (round-robin / assignment policy). Default.
//   * "pinned"       → assign to a fixed agent OR team the operator picked (targetAgentId/targetTeamId).
//   * "agent_choice" → the model may pass a target NAME (agent or team). With `destinations` saved, the
//                      names are those and nothing else; without, the live Chatwoot list of the turn.
import {
  HANDOFF_DESTINATION_DESCRIPTION_MAX,
  HANDOFF_DESTINATION_NAME_MAX,
  TOOL_INSTRUCTIONS_MAX,
} from "@/modules/agents/text-caps";

export type HandoffMode = "route" | "pinned" | "agent_choice";

// One destination of the closed list `agent_choice` may pick from. `name` is the label the model
// names and Chatwoot's name of the target when the operator picked it; the id is what is assigned.
export interface HandoffDestination {
  kind: "agent" | "team";
  id: number;
  name: string;
  // When to send a conversation here, shown to the model next to the name. null ⇒ the name alone.
  description: string | null;
  // Where a call that names no destination, or one off the list, goes. At most one per list.
  isDefault: boolean;
}

export const HANDOFF_DESTINATIONS_MAX = 25;

export interface HandoffConfig {
  mode: HandoffMode;
  // Chatwoot ids (numbers). For "pinned": at most one is set (agent takes precedence). Ignored for
  // the other modes.
  targetAgentId: number | null;
  targetTeamId: number | null;
  // Our ChatwootInstance DB id (a small BigInt stored as a number) the pinned target was picked from.
  // Agents/teams are account-scoped, so a pinned id is only valid in this account; the runtime applies
  // the pinned target ONLY when the conversation's instance matches, else it falls back to agent_choice
  // (the editor blocks pinning when the agent spans multiple accounts, this covers later binding drift).
  // null ⇒ legacy/single-account pinned (applied as before).
  targetInstanceId: number | null;
  // Optional operator-authored guidance, appended to the handoff_to_human tool description so the
  // transfer logic ("when / to whom to escalate") lives in one place instead of buried in the prompt.
  // null ⇒ no extra guidance. Trimmed + length-capped on read.
  instructions: string | null;
  // The closed list for "agent_choice", picked in the account `destinationsInstanceId` names. Empty ⇒
  // the live list of the turn, as before the list existed. Read by `handoffDestinationsFor`.
  destinations: HandoffDestination[];
  // The ChatwootInstance the destinations were picked from, kept apart from the pin's: a pin moved to
  // another account must not carry the list's ids with it, and a mode switched back must not either.
  destinationsInstanceId: number | null;
}

export const HANDOFF_DEFAULTS: HandoffConfig = {
  mode: "route",
  targetAgentId: null,
  targetTeamId: null,
  targetInstanceId: null,
  instructions: null,
  destinations: [],
  destinationsInstanceId: null,
};

// Cap operator guidance so it can't bloat the tool description / prompt budget unboundedly. The
// number lives in the shared table (with the write boundary and the editor that declare it), and is
// re-exported here so callers keep importing it next to the reader that applies it.
export { TOOL_INSTRUCTIONS_MAX } from "@/modules/agents/text-caps";

export function readToolInstructions(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? clipText(t, TOOL_INSTRUCTIONS_MAX) : null;
}

// Exported so the MCP argument schema can declare the choices without re-typing them: a mode
// added here reaches that schema by import rather than by somebody remembering.
export const HANDOFF_MODES = [
  "route",
  "pinned",
  "agent_choice",
] as const satisfies readonly HandoffMode[];

function posInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function cappedText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? clipText(t, max) : null;
}

// The stored list as the runtime may use it. An item without a kind, an id or a name is dropped, and
// so is a repeat of a target or of a name (case-insensitive), since the model picks by name and a
// name must lead to one target. Only the first default counts.
export function readHandoffDestinations(v: unknown): HandoffDestination[] {
  if (!Array.isArray(v)) return [];
  const out: HandoffDestination[] = [];
  const targets = new Set<string>();
  const names = new Set<string>();
  let hasDefault = false;
  for (const raw of v) {
    if (out.length >= HANDOFF_DESTINATIONS_MAX) break;
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const kind =
      item.kind === "agent" || item.kind === "team" ? item.kind : null;
    const id = posInt(item.id);
    const name = cappedText(item.name, HANDOFF_DESTINATION_NAME_MAX);
    if (!kind || !id || !name) continue;
    const target = `${kind}:${id}`;
    const key = name.toLowerCase();
    if (targets.has(target) || names.has(key)) continue;
    targets.add(target);
    names.add(key);
    const isDefault: boolean = item.isDefault === true && !hasDefault;
    hasDefault ||= isDefault;
    out.push({
      kind,
      id,
      name,
      description: cappedText(
        item.description,
        HANDOFF_DESTINATION_DESCRIPTION_MAX,
      ),
      isDefault,
    });
  }
  return out;
}

export function readHandoffConfig(settings: unknown): HandoffConfig {
  const s =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).handoff
      : undefined;
  if (!s || typeof s !== "object") return { ...HANDOFF_DEFAULTS };
  const bag = s as Record<string, unknown>;
  const mode = typeof bag.mode === "string" ? bag.mode : "";
  const destinations = readHandoffDestinations(bag.destinations);
  return {
    mode: (HANDOFF_MODES as readonly string[]).includes(mode)
      ? (mode as HandoffMode)
      : "route",
    targetAgentId: posInt(bag.targetAgentId),
    targetTeamId: posInt(bag.targetTeamId),
    targetInstanceId: posInt(bag.targetInstanceId),
    instructions: readToolInstructions(bag.instructions),
    destinations,
    // NOTE: no list, no account: a write that empties the list stores none, so a later list saved
    // without naming one is refused instead of applying in the old account.
    destinationsInstanceId:
      destinations.length > 0 ? posInt(bag.destinationsInstanceId) : null,
  };
}

// The closed list a turn on `instanceId` offers, or null when the turn offers the live list. The ids
// are account-scoped, so the list applies only in the account it was picked from (a list saved with
// no account applies nowhere), and on a turn outside any account (instance 0: the playground), which
// assigns nothing and shows the operator what the model is offered.
export function handoffDestinationsFor(
  hc: HandoffConfig,
  instanceId: bigint,
): HandoffDestination[] | null {
  if (hc.mode !== "agent_choice" || hc.destinations.length === 0) return null;
  // The ids mean something only in the account they were picked in: a list that does not say which
  // is never applied, and one from another account is not either.
  if (hc.destinationsInstanceId == null) return null;
  if (instanceId !== 0n && hc.destinationsInstanceId !== Number(instanceId))
    return null;
  return hc.destinations;
}

// Per-agent conversation TAKEOVER, read from `agent.settings.takeover`.
//
// A block of its own rather than a field on `handoff` above, and the reason is a write boundary, not
// taxonomy. `handoff` is config OF the handoff_to_human tool: the console's Tools tab owns it and
// REPLACES it wholesale on every save (serializeHandoff), so a field that tab's form did not carry
// would be silently reset to its default the next time anybody touched a tool. This one is not
// tool-coupled either — it applies whether or not the agent has that tool at all.
export interface TakeoverConfig {
  // A person answering the customer here (Chatwoot composer or the phone paired to the inbox's number)
  // ends the agent's attendance, like `handoff_to_human`: the conversation leaves `pending`, and the
  // gate, debounce flush and follow-ups go quiet with no new state. ON BY DEFAULT, unlike the rest of
  // the bag: the fork never moves a human-answered conversation out of `pending` itself, so off would
  // leave the agent answering over a colleague. A switch, not a constant, for flows where a person
  // seeds context and hands back; off restores the prior behaviour, and nothing else reads it.
  onHumanReply: boolean;
}

export const TAKEOVER_DEFAULTS: TakeoverConfig = { onHumanReply: true };

export function readTakeoverConfig(settings: unknown): TakeoverConfig {
  const s =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).takeover
      : undefined;
  if (!s || typeof s !== "object") return { ...TAKEOVER_DEFAULTS };
  // NOTE: explicit `false` is the only thing that turns it off. A bag with no key must project ON, and
  // so must any other value (a string, a null, a hand-edited number): the safe answer for an unreadable
  // switch keeps the agent off a conversation a person is holding.
  return {
    onHumanReply: (s as Record<string, unknown>).onHumanReply !== false,
  };
}

// The pinned target a transfer on THIS conversation may use, or null when the transfer goes to
// Chatwoot's own routing. The rule `buildToolset` applies to the handoff tool (a pin picked in
// another account names an id that is invalid here), for the transfer the runtime makes on its own,
// which has no model to fall back to `agent_choice` with.
export function pinnedHandoffTarget(
  hc: HandoffConfig,
  instanceId: bigint,
): { kind: "agent" | "team"; id: number } | null {
  if (hc.mode !== "pinned") return null;
  if (hc.targetInstanceId != null && hc.targetInstanceId !== Number(instanceId))
    return null;
  if (hc.targetAgentId) return { kind: "agent", id: hc.targetAgentId };
  if (hc.targetTeamId) return { kind: "team", id: hc.targetTeamId };
  return null;
}

// The destination a model's pick names, by name, case-insensitive. Pure; null when none does.
export function matchHandoffDestination(
  destinations: readonly HandoffDestination[],
  name: string,
): HandoffDestination | null {
  const lc = name.trim().toLowerCase();
  if (!lc) return null;
  return destinations.find((d) => d.name.toLowerCase() === lc) ?? null;
}
