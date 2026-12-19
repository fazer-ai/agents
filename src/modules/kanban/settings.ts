import { readToolInstructions } from "@/modules/handoff/settings";

// Per-agent kanban config, read from `agent.settings.kanban`: the operator's optional funnel
// guidance, appended to the kanban_move_card tool description (when/why to move a card between
// steps), and whether that tool asks the model for the basis of each move. The funnel itself stays
// anchored to the conversation's linked card (one card = one board); this is NOT a funnel selector.
export interface KanbanConfig {
  // Operator-authored funnel guidance. null ⇒ none. Trimmed + length-capped on read.
  instructions: string | null;
  // kanban_move_card takes a `basis` argument and refuses a move the model marks as a question or
  // as something still pending (graph/tools/declared-basis.ts). Only a stored `true` turns it on.
  requireBasis: boolean;
}

export const KANBAN_DEFAULTS: KanbanConfig = {
  instructions: null,
  requireBasis: false,
};

export function readKanbanConfig(settings: unknown): KanbanConfig {
  const s =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).kanban
      : undefined;
  if (!s || typeof s !== "object") return { ...KANBAN_DEFAULTS };
  const bag = s as Record<string, unknown>;
  return {
    instructions: readToolInstructions(bag.instructions),
    requireBasis: bag.requireBasis === true,
  };
}
