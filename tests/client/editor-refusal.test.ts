import { describe, expect, test } from "bun:test";
import {
  type EditorControlsShown,
  editorRefusalFields,
  editorTargetFor,
  followUpStepField,
  hasNoConsoleControl,
  sentFromPatch,
  snoozedFollowUpStepField,
  turnRulePatternField,
  UNDRAWN_TOOL_NOTES,
} from "@/client/lib/editorRefusal";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { SETTINGS_CREDENTIAL_PATHS } from "@/modules/agents/credential-paths";
import { collectOversizedTextChanges } from "@/modules/agents/text-caps";

// Where a refusal about a bag goes, when the control for it is behind one of eight tabs. The editor
// holds `name` and `systemPrompt`; everything else it writes lives in bags edited on another tab,
// and a mark on a control nobody is looking at is silence. So the editor has to know WHERE the
// control is and say so. This file guards the maps that answer that against disagreeing.

// A settings bag holding every capped field, each one over its cap, so the walker reports the
// complete set of paths a text refusal can name. Built rather than listed: the sweep below has to
// catch a field added to `text-caps.ts` later, and a hand-written list would be as blind as the map.
function everyCappedPath(): string[] {
  const long = "x".repeat(4001);
  const bag = {
    handoff: { instructions: long },
    availability: { awayMessage: long },
    contactAuth: { denyMessage: long },
    kanban: { instructions: long },
    toolGuidance: Object.fromEntries(NATIVE_TOOL_NAMES.map((n) => [n, long])),
    guardrails: {
      customPolicy: long,
      input: { templateMessage: long, generationPrompt: long },
      output: { templateMessage: long, generationPrompt: long },
    },
    vision: { extractionPrompt: long },
    followUp: { steps: [{ instructions: long }, { instructions: long }] },
    snoozedFollowUp: {
      cadences: [
        { label: null, steps: [{ instructions: long }] },
        { label: "adiar", steps: [{ instructions: long }] },
      ],
    },
  };
  return collectOversizedTextChanges(bag, undefined).map((o) => o.path);
}

// Every native tool accepts a note and the console draws four. The others can only have
// been written through REST or MCP, so a refusal about one has nowhere to send anybody, and saying
// "go to the Tools tab" about a control that is not there is worse than saying nothing.

describe("editorTargetFor", () => {
  test("every capped field either has a place in the editor or is one of the notes with no control", () => {
    // Every capped field with a textarea must be mapped, e.g. `availability.awayMessage` and
    // `contactAuth.denyMessage` on the Behavior tab; otherwise the warning says the console has no
    // field for it.
    const unplaced = everyCappedPath().filter(
      (p) => editorTargetFor(p, { guardrailsEnabled: true }) === null,
    );
    // NOTE: compared against the exported set rather than a copy of it, and it is still a real comparison:
    // `editorTargetFor` never consults that list, so this says the map's gaps are exactly the notes
    // the editor draws no field for, nothing more and nothing less.
    expect(unplaced.sort()).toEqual([...UNDRAWN_TOOL_NOTES].sort());
  });

  // The bug it catches: a rule's pattern the server refused had a mark and no place, so a save
  // from another tab showed the sentence with no link to the rule.
  test("a turn review rule's pattern lands on the Turn review section, from any tab", () => {
    for (const field of [0, 7].map(turnRulePatternField))
      expect(editorTargetFor(field, { guardrailsEnabled: true })).toEqual({
        tab: "guardrails",
        sectionId: "gr-turn-review",
      });
    // With the guardrails off the section is not drawn, and the jump goes to their switch.
    expect(editorTargetFor(turnRulePatternField(0))).toEqual({
      tab: "guardrails",
      sectionId: "gr-model",
    });
    expect(
      editorTargetFor("guardrails.turnReview.rules.0.note", {
        guardrailsEnabled: true,
      }),
    ).toBeNull();
  });

  test("the two copy fields the customer reads land on their own sections", () => {
    expect(editorTargetFor("availability.awayMessage")).toEqual({
      tab: "behavior",
      sectionId: "availability",
    });
    expect(editorTargetFor("contactAuth.denyMessage")).toEqual({
      tab: "behavior",
      sectionId: "contactAuth",
    });
  });

  test("both spellings of a settings path answer the same place", () => {
    // The wire carries two roots for the same bag: the text producer reports from the settings bag
    // (`guardrails.customPolicy`) and the credential producer from the agent row
    // (`settings.tts.credentialRef`). A reader that trusts one loses the other half of the fields.
    expect(editorTargetFor("settings.vision.extractionPrompt")).toEqual(
      editorTargetFor("vision.extractionPrompt"),
    );
    expect(editorTargetFor("settings.tts.credentialRef")).toEqual({
      tab: "behavior",
      sectionId: "tts",
    });
  });

  test("every credential the agent holds is placed, from the list the server refuses by", () => {
    // NOTE: derived from SETTINGS_CREDENTIAL_PATHS rather than restated, so a block that grows a
    // credential is placed by construction. `modelConfig` is the eighth and lives on its own column.
    for (const p of SETTINGS_CREDENTIAL_PATHS) {
      const field = `settings.${p.path.join(".")}`;
      expect(
        editorTargetFor(field, { guardrailsEnabled: true }),
        `${field} has no place in the editor`,
      ).toEqual({ tab: p.tab, sectionId: p.sectionId });
    }
    expect(editorTargetFor("modelConfig.credentialRef")).toEqual({
      tab: "general",
      sectionId: "general-model",
    });
  });

  test("with guardrails off, a guardrails field targets the section that is actually mounted", () => {
    // NOTE: GuardrailsTab draws gr-input/gr-output/gr-policy only while guardrails are ON, so with them off
    // the anchor is not in the DOM and the jump scrolls to nothing. gr-model always mounts and holds
    // the switch that brings the rest back (the config-health warning redirects the same way).
    expect(editorTargetFor("guardrails.customPolicy")).toEqual({
      tab: "guardrails",
      sectionId: "gr-model",
    });
    expect(
      editorTargetFor("settings.guardrails.credentialRef", {
        guardrailsEnabled: false,
      }),
    ).toEqual({ tab: "guardrails", sectionId: "gr-model" });
    expect(
      editorTargetFor("guardrails.customPolicy", { guardrailsEnabled: true }),
    ).toEqual({ tab: "guardrails", sectionId: "gr-policy" });
  });

  test("the follow-up model's key lands on the section that draws its picker", () => {
    const at = (followUpEnabled: boolean, snoozedFollowUpEnabled: boolean) =>
      editorTargetFor("settings.followUpModel.credentialRef", {
        ladders: { followUpEnabled, snoozedFollowUpEnabled },
      })?.sectionId;
    expect([at(true, false), at(true, true), at(false, true)]).toEqual([
      "proactive",
      "proactive",
      "snoozedFollowUp",
    ]);
  });

  test("a grant id is not an input, and is not placed", () => {
    // NOTE: `bigOrThrow` names five id fields, and every one is filled by a picker from the catalog
    // (ToolGrantsEditor builds each grant from `inst.id`). Nothing in the console types one, so the
    // refusal cannot arrive from here and there is no box to mark.
    for (const f of [
      "toolDefinitionId",
      "mcpServerConnectionId",
      "integrationInstanceId",
      "documentTemplateId",
      "knowledgeBaseIds",
    ]) {
      expect(editorTargetFor(f)).toBeNull();
    }
  });
});

// Every switch ON, so `drawn` is the tab's full set unless a test turns one off.
function view(over: Partial<EditorControlsShown> = {}): EditorControlsShown {
  return {
    tab: "behavior",
    awayEnabled: true,
    sttEnabled: true,
    ttsOn: true,
    ttsNormalize: true,
    ttsFallbackChosen: true,
    ttsSpokenNoticeShown: true,
    ttsTextChoiceShown: true,
    visionEnabled: true,
    contactAuthEnabled: true,
    contactAuthEndpointShown: true,
    memoryCompactionEnabled: true,
    modelFallbackChosen: true,
    decisionsEngineShown: true,
    guardrailsEnabled: true,
    guardrailsChatModelShown: true,
    guardrailsClassifierShown: true,
    guardrailsGroundingModelShown: true,
    followUpEnabled: true,
    followUpSteps: 2,
    turnRules: 0,
    turnRulesShown: true,
    snoozedFollowUpEnabled: true,
    snoozedFollowUpSteps: [1, 2],
    followUpModelShown: true,
    ...over,
  };
}

describe("hasNoConsoleControl", () => {
  test("only the native-tool notes the editor draws no field for", () => {
    // NOTE: the claim has to be DERIVABLE, not inferred from this map having no entry: an absent
    // target would say `settings.modelFallback.model` or `observability.fullDetailUntil` can only be
    // changed through the API, about pickers that are on screen. `toolGuidance` is the one closed
    // set: every name in NATIVE_TOOL_NAMES, four drawn.
    for (const f of UNDRAWN_TOOL_NOTES) {
      expect(hasNoConsoleControl(f), f).toBe(true);
      // Both wire spellings, since the credential producer prefixes and the text one does not.
      expect(hasNoConsoleControl(`settings.${f}`), f).toBe(true);
    }
    expect(UNDRAWN_TOOL_NOTES.length).toBe(NATIVE_TOOL_NAMES.length - 4);
  });

  test("never for a value the console draws, mapped or not", () => {
    for (const f of [
      "toolGuidance.set_labels",
      "settings.modelFallback.model",
      "observability.fullDetailUntil",
      "toolPreconditions.set_labels",
      "guardrails.customPolicy",
      "name",
    ]) {
      expect(hasNoConsoleControl(f), f).toBe(false);
    }
  });

  test("the three targeted-not-owned paths still have somewhere to send the operator", () => {
    // Owning means marking one box with one value, and none of these is that: preconditions are a
    // list, the fallback model comes from a picker, the observability window is a datetime. Targeting
    // is the weaker and honest claim, and it is what the banner's jump needs.
    const { owned } = editorRefusalFields(view());
    for (const [field, sectionId] of [
      ["settings.modelFallback.model", "modelFallback"],
      ["observability.fullDetailUntil", "observability"],
      ["toolPreconditions.set_labels", "tools-preconditions"],
    ] as const) {
      expect(editorTargetFor(field)?.sectionId, field).toBe(sectionId);
      expect(owned, field).not.toContain(field);
    }
  });
});

describe("editorRefusalFields", () => {
  test("every credential the server can refuse is owned by the editor", () => {
    // The other direction: every path in SETTINGS_CREDENTIAL_PATHS must reach the editor's own
    // list (e.g. `settings.modelFallback.credentialRef`), or the server could refuse a field this page
    // neither marks nor announces. Asserted against the SERVER's list, which is the one that grows.
    const { owned } = editorRefusalFields(view());
    for (const p of SETTINGS_CREDENTIAL_PATHS) {
      const field = `settings.${p.path.join(".")}`;
      expect(owned, `${field} is refusable and unowned`).toContain(field);
    }
    expect(owned).toContain("modelConfig.credentialRef");
  });

  test("every declared name is drawn by the tab it is declared under", () => {
    // The anti-drift half: the per-tab lists and the target map are two statements about the same
    // thing, and a name that moves in one and not the other sends the operator to the wrong tab.
    for (const tab of [
      "general",
      "behavior",
      "guardrails",
      "tools",
      "channelRedirect",
    ]) {
      for (const field of editorRefusalFields(view({ tab })).drawn) {
        expect(
          editorTargetFor(field, { guardrailsEnabled: true })?.tab as string,
          `${field} is declared on ${tab}`,
        ).toBe(tab);
      }
    }
  });

  test("what a tab draws is a subset of what the editor owns", () => {
    const { owned } = editorRefusalFields(view({ tab: "general" }));
    for (const tab of ["general", "behavior", "guardrails", "tools"]) {
      for (const field of editorRefusalFields(view({ tab })).drawn) {
        expect(owned, `${field} is drawn but not owned`).toContain(field);
      }
    }
  });

  test("a control behind an off switch is owned and NOT drawn", () => {
    // Not about when the refusal arrives: the operator can turn Vision off while its credential
    // refusal is standing, so the mark is held on a control no longer in the DOM, and only `drawn`
    // saying so gets the sentence back on screen.
    const off = editorRefusalFields(view({ visionEnabled: false }));
    expect(off.owned).toContain("settings.vision.credentialRef");
    expect(off.owned).toContain("vision.extractionPrompt");
    expect(off.drawn).not.toContain("settings.vision.credentialRef");
    expect(off.drawn).not.toContain("vision.extractionPrompt");

    const on = editorRefusalFields(view());
    expect(on.drawn).toContain("settings.vision.credentialRef");
    expect(on.drawn).toContain("vision.extractionPrompt");
  });

  test("each switch answers for its own controls and nobody else's", () => {
    // A table rather than one case, because the failure this guards is a wire crossed between two
    // switches: a field that disappears when the wrong section is turned off is exactly as silent as
    // one that never disappears.
    const cases: Array<[Partial<EditorControlsShown>, string[]]> = [
      [{ awayEnabled: false }, ["availability.awayMessage"]],
      [{ sttEnabled: false }, ["settings.stt.credentialRef"]],
      [{ ttsOn: false }, ["settings.tts.credentialRef"]],
      [{ ttsNormalize: false }, ["settings.tts.normalizeCredentialRef"]],
      [{ contactAuthEnabled: false }, ["contactAuth.denyMessage"]],
      [
        { contactAuthEndpointShown: false },
        ["settings.contactAuth.credentialRef"],
      ],
      [
        { memoryCompactionEnabled: false },
        ["settings.memory.compaction.credentialRef"],
      ],
      [
        { modelFallbackChosen: false },
        ["settings.modelFallback.credentialRef"],
      ],
      [{ followUpModelShown: false }, ["settings.followUpModel.credentialRef"]],
      [
        { followUpEnabled: false },
        [followUpStepField(0), followUpStepField(1)],
      ],
      [
        { snoozedFollowUpEnabled: false },
        [
          snoozedFollowUpStepField(0, 0),
          snoozedFollowUpStepField(1, 0),
          snoozedFollowUpStepField(1, 1),
        ],
      ],
    ];
    for (const [off, gone] of cases) {
      const drawn = editorRefusalFields(view(off)).drawn;
      const full = editorRefusalFields(view()).drawn;
      expect(
        full.filter((f) => !drawn.includes(f)).sort(),
        JSON.stringify(off),
      ).toEqual([...gone].sort());
    }
  });

  test("guardrails off takes its whole tab's controls with it", () => {
    // GuardrailsTab draws gr-input/gr-output/gr-policy AND the credential picker only while the
    // switch is on; gr-model is the section that survives, and it holds the switch.
    const off = editorRefusalFields(
      view({
        tab: "guardrails",
        guardrailsEnabled: false,
        guardrailsChatModelShown: false,
        guardrailsClassifierShown: false,
        guardrailsGroundingModelShown: false,
      }),
    );
    expect(off.drawn).toEqual([]);
    expect(
      editorRefusalFields(view({ tab: "guardrails" })).drawn.length,
    ).toBeGreaterThan(0);
  });

  test("the guardrails tab draws the credential of whoever judges, not the other one", () => {
    const chat = editorRefusalFields(
      view({ tab: "guardrails", guardrailsClassifierShown: false }),
    ).drawn;
    expect(chat).toContain("settings.guardrails.credentialRef");
    expect(chat).not.toContain("settings.guardrails.decisions.credentialRef");
    const classifier = editorRefusalFields(
      view({ tab: "guardrails", guardrailsChatModelShown: false }),
    ).drawn;
    expect(classifier).toContain("settings.guardrails.decisions.credentialRef");
    expect(classifier).not.toContain("settings.guardrails.credentialRef");
  });

  test("the follow-up notes stop where the editor's step list does", () => {
    // A mark on a step that does not exist is a name nothing renders, which is the silence this
    // whole mechanism is against.
    const { drawn } = editorRefusalFields(view({ followUpSteps: 2 }));
    expect(drawn).toContain(followUpStepField(0));
    expect(drawn).toContain(followUpStepField(1));
    expect(drawn).not.toContain(followUpStepField(2));
  });

  // The bug it catches: the server refused a rule's pattern under a name the editor did not
  // know, so no tab was pointed at and the field stayed unmarked.
  test("a turn review rule's pattern is a field the editor owns, drawn while the rules are", () => {
    const shown = editorRefusalFields(
      view({ tab: "guardrails", turnRules: 2, turnRulesShown: true }),
    );
    const names = [0, 1].map(turnRulePatternField);
    expect(names).toEqual([
      "guardrails.turnReview.rules.0.pattern",
      "guardrails.turnReview.rules.1.pattern",
    ]);
    for (const name of names) {
      expect(shown.owned).toContain(name);
      expect(shown.drawn).toContain(name);
    }
    expect(shown.owned).not.toContain(turnRulePatternField(2));
    // Owned and not drawn behind another tab, or with the rules hidden.
    for (const hidden of [
      view({ tab: "behavior", turnRules: 2 }),
      view({ tab: "guardrails", turnRules: 2, turnRulesShown: false }),
    ]) {
      const f = editorRefusalFields(hidden);
      expect(f.owned).toContain(names[0] as string);
      expect(f.drawn).not.toContain(names[0] as string);
    }
  });

  test("the snoozed follow-up notes stop where each cadence's step list does", () => {
    const { drawn, owned } = editorRefusalFields(
      view({ snoozedFollowUpSteps: [1, 2] }),
    );
    expect(drawn).toContain(snoozedFollowUpStepField(0, 0));
    expect(drawn).toContain(snoozedFollowUpStepField(1, 1));
    expect(drawn).not.toContain(snoozedFollowUpStepField(0, 1));
    expect(drawn).not.toContain(snoozedFollowUpStepField(2, 0));
    // ...and the name is the one the server refuses with, which lands on the section.
    expect(owned).toContain(
      "snoozedFollowUp.cadences[1].steps[1].instructions",
    );
    expect(editorTargetFor(snoozedFollowUpStepField(1, 0))?.sectionId).toBe(
      "snoozedFollowUp",
    );
  });

  test("a tab the editor writes nothing on declares nothing", () => {
    expect(editorRefusalFields(view({ tab: "playground" })).drawn).toEqual([]);
  });
});

describe("the write boundary the declaration rests on", () => {
  // NOTE: the per-tab lists do not carry the switches inside a section (vision off hides the extraction
  // prompt; the gate off hides the deny message). That is exact only because the server refuses text
  // a write INTRODUCES or CHANGES and nothing else, so a changed field's control was on screen. If
  // that stops being true, the declaration claims controls the operator cannot see, and this fails.
  test("a stored oversized value this write does not touch is not refused", () => {
    const long = "x".repeat(5000);
    const stored = { vision: { extractionPrompt: long } };
    expect(collectOversizedTextChanges({ ...stored }, stored)).toEqual([]);
  });

  test("the same value changed IS refused", () => {
    const stored = { vision: { extractionPrompt: "x".repeat(5000) } };
    const next = { vision: { extractionPrompt: "y".repeat(5000) } };
    expect(
      collectOversizedTextChanges(next, stored).map((o) => o.path),
    ).toEqual(["vision.extractionPrompt"]);
  });
});

// What a write carried, read from the request rather than from what is on screen. `sent` decides
// whether `placeRefusal` compares the refused value against the box, and whether a successful save
// clears the mark; both go wrong quietly when it under-reports. The editor sends more than it
// draws: `buildSettings()` serializes the whole bag, and `saveGuardrails` resends the guardrails
// block whether or not the switch is on.
describe("sentFromPatch", () => {
  const OWNED = editorRefusalFields(view()).owned;

  test("a settings block carried by a switched-off section still counts as sent", () => {
    // Guardrails off, the block still on the wire. Without it the refusal is marked with no
    // staleness comparison, so the server's sentence lands under whatever the operator typed while
    // the request was out.
    const sent = sentFromPatch(
      { settings: { guardrails: { customPolicy: "over the cap" } } },
      OWNED,
    );
    expect(Object.hasOwn(sent, "guardrails.customPolicy")).toBe(true);
    expect(sent["guardrails.customPolicy"]).toBe("over the cap");
  });

  test("both spellings resolve into the same bag", () => {
    const sent = sentFromPatch(
      {
        name: "ACME",
        modelConfig: { credentialRef: "vault:1" },
        settings: { tts: { credentialRef: "vault:2" } },
      },
      OWNED,
    );
    expect(sent.name).toBe("ACME");
    expect(sent["modelConfig.credentialRef"]).toBe("vault:1");
    expect(sent["settings.tts.credentialRef"]).toBe("vault:2");
  });

  test("a follow-up step is read by its index", () => {
    const sent = sentFromPatch(
      { settings: { followUp: { steps: [{ instructions: "a" }, {}] } } },
      OWNED,
    );
    expect(sent[followUpStepField(0)]).toBe("a");
    expect(Object.hasOwn(sent, followUpStepField(1))).toBe(false);
  });

  test("a name the patch does not mention is absent, not undefined", () => {
    // The distinction is the whole point: `placeRefusal` reads `Object.hasOwn` to decide whether
    // there is anything to compare, so a key present with `undefined` would claim the write carried
    // a value it never sent.
    const sent = sentFromPatch({ name: "ACME" }, OWNED);
    expect(Object.hasOwn(sent, "settings.tts.credentialRef")).toBe(false);
    expect(Object.hasOwn(sent, "name")).toBe(true);
  });

  test("a value explicitly sent as null is carried", () => {
    // `buildSettings` writes `credentialRef: null` to clear one, and that IS what the write sent.
    const sent = sentFromPatch(
      { settings: { stt: { credentialRef: null } } },
      OWNED,
    );
    expect(Object.hasOwn(sent, "settings.stt.credentialRef")).toBe(true);
    expect(sent["settings.stt.credentialRef"]).toBeNull();
  });

  test("a grant-only request carries nothing", () => {
    expect(sentFromPatch({}, OWNED)).toEqual({});
  });
});
