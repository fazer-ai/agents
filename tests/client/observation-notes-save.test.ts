import { describe, expect, test } from "bun:test";
import {
  type BehaviorState,
  editedBlocks,
} from "@/client/pages/agents/behaviorSave";
import {
  monitoringPatch,
  observationToForm,
} from "@/client/pages/agents/observationFormState";

// The note trigger (agents#2002) is saved by the Behavior tab over a block that already exists. The
// save writes only the timing half of `monitoring` onto the stored block, and a key missing from that
// half kept its stored value: the first save of the trigger worked and every later one was lost.

const stored = {
  monitoring: {
    engine: "llm",
    analysis: "notes_only",
    notes: { trigger: "prefix", prefix: "/ra" },
    window: { messages: 20 },
    debounce: { windowSeconds: 20, maxWindowSeconds: 60 },
  },
};

const state = (monitoring: unknown) =>
  ({ monitoring }) as unknown as BehaviorState;

describe("saving the note trigger over a stored block", () => {
  test("a change of trigger and analysis reaches the block the save writes", () => {
    const form = {
      ...observationToForm(stored),
      analysis: "incremental" as const,
      noteTrigger: "off" as const,
    };
    const fromForm = monitoringPatch(form, true);
    const out = editedBlocks(
      fromForm,
      state(form),
      state(observationToForm(stored)),
      stored,
    ) as { monitoring?: Record<string, unknown> };
    expect(out.monitoring?.analysis).toBe("incremental");
    expect(out.monitoring?.notes).toEqual({ trigger: "off", prefix: "/ra" });
  });

  test("a new prefix reaches it too", () => {
    const form = { ...observationToForm(stored), notePrefix: "/triagem" };
    const out = editedBlocks(
      monitoringPatch(form, true),
      state(form),
      state(observationToForm(stored)),
      stored,
    ) as { monitoring?: Record<string, unknown> };
    expect(out.monitoring?.notes).toEqual({
      trigger: "prefix",
      prefix: "/triagem",
    });
  });
});
