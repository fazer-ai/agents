import type { StructuredToolInterface } from "@langchain/core/tools";
import { xmlAttr, xmlEscape } from "@/lib/xml";
import type { KanbanContext } from "@/modules/chatwoot/kanban";

// THIS card's position as an XML block: its board and current step. It is rendered in the system
// prompt by buildKanbanCardSection, never in a tool description: a question about the step is then
// answered without going through the tool that moves the card, and a move changes no tool definition.
function kanbanPositionXml(k: KanbanContext): string {
  const lines: string[] = [`<kanban_card${xmlAttr("board", k.boardName)}>`];
  if (k.currentStepName)
    lines.push(
      `  <current_step>${xmlEscape(k.currentStepName)}</current_step>`,
    );
  lines.push("</kanban_card>");
  return lines.join("\n");
}

// The board's steps for kanban_move_card's description, next to the argument they are values of
// (`targetStep`): the operator's per-step note is the element text and cancelled/lost steps carry
// status="cancelled". They change only when the board is edited, so a move leaves the definition as
// it was. A model reading them beside the argument picks a step the customer said was not reached
// less often than one reading them in the system prompt.
export function kanbanStepsXml(k: KanbanContext): string | undefined {
  if (k.steps.length === 0) return undefined;
  const lines: string[] = [`<available_steps${xmlAttr("board", k.boardName)}>`];
  for (const s of k.steps) {
    const status = s.cancelled ? ' status="cancelled"' : "";
    lines.push(
      s.description
        ? `  <step${xmlAttr("name", s.name)}${status}>${xmlEscape(s.description)}</step>`
        : `  <step${xmlAttr("name", s.name)}${status}/>`,
    );
  }
  lines.push("</available_steps>");
  return lines.join("\n");
}

// Where the card's position travels from the two card tools to the prompt builder.
const KANBAN_CARD_META = "kanbanCard";

export function withKanbanCard<T extends StructuredToolInterface>(
  tool: T,
  k: KanbanContext | undefined,
): T {
  if (!k) return tool;
  const meta = (tool as { metadata?: Record<string, unknown> }).metadata;
  (tool as { metadata?: Record<string, unknown> }).metadata = {
    ...(meta ?? {}),
    [KANBAN_CARD_META]: kanbanPositionXml(k),
  };
  return tool;
}

/**
 * The system-prompt section with the linked card's position, read once per turn. Present only when
 * the turn's toolset holds kanban_move_card or update_kanban_task on a conversation with a card, so an
 * agent without a kanban tool gets the same prompt as before. Built from the assembled toolset, like
 * the MCP section, so every caller that builds a prompt over the tools gets it.
 */
export function buildKanbanCardSection(
  tools: readonly StructuredToolInterface[],
): string | null {
  for (const t of tools) {
    const xml = (t as { metadata?: Record<string, unknown> }).metadata?.[
      KANBAN_CARD_META
    ];
    if (typeof xml !== "string") continue;
    return [
      "## Card do kanban desta conversa",
      "Posição atual do card vinculado a esta conversa, lida no início deste turno: o quadro e a etapa em que o card está.",
      xml,
    ].join("\n");
  }
  return null;
}
