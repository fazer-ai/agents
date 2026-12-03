import { describe, expect, test } from "bun:test";
import {
  followUpToForm,
  followUpToStored,
} from "@/client/pages/agents/followUpFormState";
import { readFollowUpConfig } from "@/modules/followups/settings";
import { followUpStepFields } from "../utils/followup-step-fields";

// The Behavior save REPLACES the whole `followUp` block with what the form holds, and each step is
// rebuilt field by field, so a field the form does not carry is DELETED on the next save. A step is
// a bag of optional fields, so the guard is not a hand-written list: it is the field list of
// `FollowUpStep` itself, read off the source the runtime consumes.

// Every interface field, each set to something a default read would NOT produce, so a field the
// form drops comes back different rather than coincidentally equal.
const FULL_STEP = {
  delayValue: 3,
  delayUnit: "days",
  instructions: "ask about the pending payment",
  assignLabels: ["awaiting-payment"],
  resolve: true,
  ignoreAppointmentPause: true,
  template: {
    name: "passo_visita",
    language: "pt_BR",
    category: "UTILITY",
    params: ["{{primeiro_nome}}"],
    headerParams: [],
    buttonParams: [],
    content: null,
  },
};

describe("agent editor follow-up round-trip", () => {
  // NOTE: the helper throws on an empty parse, so this is the assertion that the list is the RIGHT one:
  // it names a known field, and every check below iterates over it.
  test("the field list is read off the interface, and it names the new field", () => {
    expect(followUpStepFields()).toContain("ignoreAppointmentPause");
  });

  // The guard that catches the NEXT field: `FollowUpStep` growing a key the form does not carry
  // fails here, at the moment it is added.
  test("the form carries every field the step interface declares", () => {
    expect(Object.keys(FULL_STEP).sort()).toEqual(followUpStepFields());
    const round = followUpToStored(
      followUpToForm({ followUp: { enabled: true, steps: [FULL_STEP] } }),
    );
    expect(Object.keys(round.steps[0] ?? {}).sort()).toEqual(
      followUpStepFields(),
    );
    expect(round.steps[0]).toEqual(FULL_STEP);
  });

  // NOTE: the switch is HIDDEN while the agent-wide pause is off, because there it decides nothing. Hidden
  // is not off: turning the pause off, saving, and turning it back on must not clear every step's
  // exemption.
  test("an exemption survives a save made while the agent-wide pause is off", () => {
    const stored = {
      followUp: {
        enabled: true,
        pauseWhileAppointment: false,
        steps: [
          { delayValue: 1, delayUnit: "hours", instructions: "" },
          FULL_STEP,
        ],
      },
    };
    const round = followUpToStored(followUpToForm(stored));
    expect(round.pauseWhileAppointment).toBe(false);
    expect(round.steps[1]?.ignoreAppointmentPause).toBe(true);
  });

  // A step that did not opt out writes no key at all, so an agent saved through this form stays
  // byte-comparable with one that was never opened.
  test("a step without the exemption writes no key for it", () => {
    const round = followUpToStored(followUpToForm({}));
    expect(round.steps[0]).toEqual({
      delayValue: 60,
      delayUnit: "minutes",
      instructions: "",
    });
  });

  // The step's template is optional like the other fields: one removed in the form, or added and left
  // unchosen, writes no key, so the step falls back to its kind's template.
  test("a step template removed or left unchosen writes no key", () => {
    const form = followUpToForm({
      followUp: { enabled: true, steps: [FULL_STEP, FULL_STEP] },
    });
    const [first, second] = form.steps;
    if (!first || !second?.template) throw new Error("two steps");
    first.template = null;
    second.template = { ...second.template, name: "  " };
    const round = followUpToStored(form);
    expect(round.steps.map((s) => "template" in s)).toEqual([false, false]);
  });

  // And what the form writes is what the runtime reads back: the pair is only worth anything if
  // the reader agrees, since the reader is what the sweep and the handler consult.
  test("what the form stores is what the runtime reader sees", () => {
    const stored = followUpToStored(
      followUpToForm({ followUp: { enabled: true, steps: [FULL_STEP] } }),
    );
    const cfg = readFollowUpConfig({ followUp: stored });
    expect(cfg.steps[0]?.ignoreAppointmentPause).toBe(true);
    expect(cfg.steps[0]?.template?.name).toBe("passo_visita");
    expect(cfg.steps[0]?.delayValue).toBe(3);
    expect(cfg.pauseWhileAppointment).toBe(true);
  });
});

// A step with no delay stored runs on the runtime reader's default, and the Behavior save rewrites
// the whole block, so the form has to load that same default or an unrelated save changes the delay.
describe("a delay the operator never set", () => {
  for (const [label, settings] of [
    ["an agent with no followUp block", {}],
    ["a step stored without a delay", { followUp: { steps: [{}] } }],
  ] as const) {
    test(`${label}: a save leaves the delay the runtime runs on`, () => {
      const runtime = readFollowUpConfig(settings).steps[0];
      const saved = readFollowUpConfig({
        followUp: followUpToStored(followUpToForm(settings)),
      }).steps[0];
      expect(saved?.delayValue).toEqual(runtime?.delayValue);
      expect(saved?.delayUnit).toEqual(runtime?.delayUnit);
    });
  }
});
