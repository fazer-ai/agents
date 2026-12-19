import type { ConversationPriorityState } from "./ConversationPriorityFields";
import type { CrossInboxCaseState } from "./CrossInboxCaseFields";
import type { ResolveConversationState } from "./ResolveConversationFields";
import type { SendImageState } from "./SendImageFields";

// What the Tools tab sets only for an agent that answers: the text a model reads (transfer
// instructions, funnel guidance, usage guidance), what a model is asked before it moves the card,
// the summary a model writes before a handoff, and
// the settings of the tools a rule cannot fire (labels on close, the case inbox, image hosts). An agent on questions and rules has no model to read it and does not draw these fields,
// so its Tools save writes them as stored, and an edit made before the switch stays pending for a
// switch back, like the instructions and the chat model on General.
export interface ToolGuidance {
  handoffInstructions: string;
  kanbanInstructions: string;
  kanbanRequireBasis: boolean;
  customAttributeInstructions: string;
  labelInstructions: string;
  updateKanbanTaskInstructions: string;
  transferWithSummary: boolean;
  resolveConversation: ResolveConversationState;
  crossInboxCase: CrossInboxCaseState;
  sendImage: SendImageState;
  conversationPriority: ConversationPriorityState;
}

// The `kanban` block a Tools save writes. `requireBasis` is written only when on: off is the
// absent key, so saving an agent that never used it stores the block it had.
export function kanbanBlockOf(g: ToolGuidance): Record<string, unknown> {
  return {
    instructions: g.kanbanInstructions.trim() || null,
    ...(g.kanbanRequireBasis ? { requireBasis: true } : {}),
  };
}

// What a Tools save writes: the form's guidance, or the stored one when `stored` is given (the
// decisions engine).
export function guidanceToSave(
  form: ToolGuidance,
  stored: ToolGuidance | null,
): ToolGuidance {
  return stored ?? form;
}

// Whether the form holds guidance a save of this engine does not write.
export function guidanceDraftHidden(
  form: ToolGuidance,
  stored: ToolGuidance | null,
): boolean {
  return stored !== null && JSON.stringify(form) !== JSON.stringify(stored);
}
