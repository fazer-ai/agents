import { describe, expect, test } from "bun:test";
import {
  guidanceDraftHidden,
  guidanceToSave,
  kanbanBlockOf,
  type ToolGuidance,
} from "@/client/pages/agents/toolGuidance";

// On questions and rules the Tools tab does not draw the text a model reads, so its save writes that
// text as stored and an edit made before the switch is kept as a pending draft, not saved unseen.
const STORED: ToolGuidance = {
  handoffInstructions: "escalar só depois de duas tentativas",
  kanbanInstructions: "",
  kanbanRequireBasis: false,
  customAttributeInstructions: "",
  labelInstructions: "uma etiqueta por assunto",
  updateKanbanTaskInstructions: "",
  transferWithSummary: true,
  resolveConversation: { assignLabels: ["vip"] },
  conversationPriority: { instructions: "", allowed: [] },
  crossInboxCase: {
    targetInboxId: "",
    targetInstanceId: "",
    originLabel: "",
    caseLabels: [],
    caseAttributeKey: "",
    mergeContacts: false,
    resolveOrigin: false,
    subjectTemplate: "",
    openingTemplate: "",
    noteTemplate: "",
    carryMode: "off",
    carryFileTypes: ["image", "file"],
    carryMaxFiles: 10,
  },
  sendImage: { allowedHosts: "" },
};
const EDITED: ToolGuidance = {
  ...STORED,
  labelInstructions: "editada antes de trocar de motor",
};

describe("the guidance a Tools save writes", () => {
  test("on questions and rules, the stored text, and the edit stays a draft", () => {
    expect(guidanceToSave(EDITED, STORED)).toEqual(STORED);
    expect(guidanceDraftHidden(EDITED, STORED)).toBe(true);
    expect(guidanceDraftHidden(STORED, STORED)).toBe(false);
  });

  test("on the language model, the form's text, with nothing hidden", () => {
    expect(guidanceToSave(EDITED, null)).toEqual(EDITED);
    expect(guidanceDraftHidden(EDITED, null)).toBe(false);
  });
});

// The summary before a handoff is a model's too: switched off before the engine changed, it stays a
// draft rather than being saved unseen.
test("the summary switch is a hidden draft on questions and rules", () => {
  const off = { ...STORED, transferWithSummary: false };
  expect(guidanceToSave(off, STORED).transferWithSummary).toBe(true);
  expect(guidanceDraftHidden(off, STORED)).toBe(true);
});

// What a model is asked before it moves the card is a model's as well.
test("the basis switch is a hidden draft on questions and rules", () => {
  const on = { ...STORED, kanbanRequireBasis: true };
  expect(guidanceToSave(on, STORED).kanbanRequireBasis).toBe(false);
  expect(guidanceDraftHidden(on, STORED)).toBe(true);
  expect(guidanceToSave(on, null).kanbanRequireBasis).toBe(true);
});

describe("the kanban block a Tools save writes", () => {
  test("off is the absent key, beside the tidied guidance", () => {
    expect(
      kanbanBlockOf({ ...STORED, kanbanInstructions: "  move on a quote " }),
    ).toEqual({ instructions: "move on a quote" });
    expect(kanbanBlockOf(STORED)).toEqual({ instructions: null });
  });

  test("on is written as true, with the guidance or without it", () => {
    expect(kanbanBlockOf({ ...STORED, kanbanRequireBasis: true })).toEqual({
      instructions: null,
      requireBasis: true,
    });
    expect(
      kanbanBlockOf({
        ...STORED,
        kanbanInstructions: "move on a quote",
        kanbanRequireBasis: true,
      }),
    ).toEqual({ instructions: "move on a quote", requireBasis: true });
  });
});
