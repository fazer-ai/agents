import { describe, expect, test } from "bun:test";
import {
  guardrailsChatModelShown,
  playgroundGuardrailsUsable,
  readGuardrailsFormState,
  rememberTurnRules,
  storedWholeTurnRules,
  turnRulesIncomplete,
  withoutIncompleteTurnRules,
} from "@/client/pages/agents/guardrailsFormState";
import {
  CUSTOM_POLICY_MAX,
  GENERATION_PROMPT_MAX,
  GROUNDING_SCOPE_MAX,
  TEMPLATE_MESSAGE_MAX,
} from "@/modules/agents/text-caps";
import { readGuardrailsConfig } from "@/modules/guardrails/settings";

// The runtime reader clips prose to its cap, which is what keeps a malformed row from reaching the
// model, and is exactly wrong for the editor: a row stored over the cap would hydrate AT the limit,
// so the counter reads clean while every save is refused for text the operator cannot see. Every
// other block hydrates raw (readBehaviorState reads the bag with str()); guardrails was the one that
// went through its reader.

const over = (max: number) => "a".repeat(max + 500);

describe("guardrails form state", () => {
  // The bug it catches: the editor drew a turn review it was about to create or switch on with the
  // model reviewer on, the read default, and saved it so.
  test("the model reviewer is drawn off for a turn review the editor creates or switches on, and as read otherwise", () => {
    const judge = (settings: unknown) =>
      readGuardrailsFormState(settings).turnReview.judge;
    const stored = (turnReview: object) => ({
      guardrails: { enabled: true, turnReview },
    });
    expect({
      noSettings: judge({}),
      noBlock: judge({ guardrails: { enabled: true } }),
      off: judge(stored({ enabled: false })),
      legacyOn: judge(stored({ enabled: true })),
      storedOn: judge(stored({ enabled: false, judge: true })),
      storedOff: judge(stored({ enabled: true, judge: false })),
    }).toEqual({
      noSettings: false,
      noBlock: false,
      off: false,
      legacyOn: true,
      storedOn: true,
      storedOff: false,
    });
  });

  test("an over-cap customPolicy hydrates whole, while the runtime reader still clips it", () => {
    const settings = { guardrails: { customPolicy: over(CUSTOM_POLICY_MAX) } };
    expect(readGuardrailsFormState(settings).customPolicy.length).toBe(
      CUSTOM_POLICY_MAX + 500,
    );
    expect(readGuardrailsConfig(settings).customPolicy.length).toBe(
      CUSTOM_POLICY_MAX,
    );
  });

  test("an over-cap grounding scope hydrates whole, and the rest of the grounding block still comes from the reader", () => {
    const settings = {
      guardrails: {
        factualGrounding: {
          enabled: true,
          sourceTools: [" catalogo "],
          scopeGuidance: over(GROUNDING_SCOPE_MAX),
        },
      },
    };
    const fg = readGuardrailsFormState(settings).factualGrounding;
    expect([fg.scopeGuidance.length, fg.enabled, fg.sourceTools]).toEqual([
      GROUNDING_SCOPE_MAX + 500,
      true,
      ["catalogo"],
    ]);
    expect(
      readGuardrailsConfig(settings).factualGrounding.scopeGuidance.length,
    ).toBe(GROUNDING_SCOPE_MAX);
  });

  test("both directions hydrate their over-cap template and generation text whole", () => {
    const settings = {
      guardrails: {
        input: {
          templateMessage: over(TEMPLATE_MESSAGE_MAX),
          generationPrompt: over(GENERATION_PROMPT_MAX),
        },
        output: {
          templateMessage: over(TEMPLATE_MESSAGE_MAX),
          generationPrompt: over(GENERATION_PROMPT_MAX),
        },
      },
    };
    const form = readGuardrailsFormState(settings);
    for (const dir of ["input", "output"] as const) {
      expect(form[dir].templateMessage.length).toBe(TEMPLATE_MESSAGE_MAX + 500);
      expect(form[dir].generationPrompt.length).toBe(
        GENERATION_PROMPT_MAX + 500,
      );
    }
  });

  // The cap counts the RAW length (what the browser enforces maxLength against, and what the server
  // refuses on), so trailing whitespace can push a value over while the trimmed text fits. Hydrating
  // the trimmed value there would show a field at exactly the limit that the server keeps refusing.
  test("a value that is over the cap only because of whitespace hydrates whole", () => {
    const raw = `${"a".repeat(CUSTOM_POLICY_MAX)}     `;
    expect(
      readGuardrailsFormState({ guardrails: { customPolicy: raw } })
        .customPolicy,
    ).toBe(raw);
  });

  test("a value within the cap keeps the reader's trimmed text", () => {
    const form = readGuardrailsFormState({
      guardrails: {
        customPolicy: "  no competitors  ",
        input: { templateMessage: "  hold on  " },
      },
    });
    expect(form.customPolicy).toBe("no competitors");
    expect(form.input.templateMessage).toBe("hold on");
  });

  test("the other fields still come from the reader", () => {
    const form = readGuardrailsFormState({
      guardrails: {
        enabled: true,
        provider: "anthropic",
        competitors: ["acme"],
        output: { action: "silent" },
      },
    });
    expect(form.enabled).toBe(true);
    expect(form.provider).toBe("anthropic");
    expect(form.competitors).toEqual(["acme"]);
    expect(form.output.action).toBe("silent");
  });

  test("a malformed bag falls through to the reader instead of throwing", () => {
    expect(readGuardrailsFormState(undefined).customPolicy).toBe("");
    expect(readGuardrailsFormState({ guardrails: "nope" }).customPolicy).toBe(
      "",
    );
    expect(
      readGuardrailsFormState({ guardrails: { customPolicy: 42, input: [] } })
        .customPolicy,
    ).toBe("");
    expect(
      readGuardrailsFormState({
        guardrails: { input: { templateMessage: null } },
      }).input.templateMessage.length,
    ).toBeGreaterThan(0);
  });
});

// The bug it catches: the chat model's credential picker drawn for turn review under Decisions
// screening, while a refusal of that credential was routed as if the picker were hidden.
describe("guardrailsChatModelShown", () => {
  test("the chat model fields show for the chat classifier, or for turn review under Decisions", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const decisions = { ...on, classifier: "decisions" as const };
    expect([
      guardrailsChatModelShown({ ...on, classifier: "chat" as const }),
      guardrailsChatModelShown(decisions),
      guardrailsChatModelShown({
        ...decisions,
        turnReview: { ...on.turnReview, enabled: true, judge: true },
      }),
      guardrailsChatModelShown({ ...on, enabled: false }),
    ]).toEqual([true, false, true, false]);
  });

  // The bug it catches: under Decisions, with the model reviewer off, the fields were hidden
  // while factual grounding set to "Same as the guardrails" still ran on them.
  // And the inheritance is the runtime's own (`resolveModelOverride`): a model of its own on the
  // same provider with no key of its own still runs on the guardrails key.
  test("they stay for a factual grounding that runs on their key, and not for one with its own", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const rulesOnly = {
      ...on,
      classifier: "decisions" as const,
      provider: "openai" as const,
      turnReview: { ...on.turnReview, enabled: true, judge: false },
    };
    const grounded = (own: Partial<typeof on.factualGrounding>) => ({
      ...rulesOnly,
      factualGrounding: { ...on.factualGrounding, enabled: true, ...own },
    });
    expect([
      guardrailsChatModelShown(rulesOnly),
      guardrailsChatModelShown(grounded({ provider: null })),
      guardrailsChatModelShown(
        grounded({ provider: "openai", model: "gpt-4o-mini" }),
      ),
      guardrailsChatModelShown(
        grounded({
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: "vault:9",
        }),
      ),
      guardrailsChatModelShown(
        grounded({
          provider: "anthropic",
          model: "claude-haiku-5-5",
          credentialRef: "vault:9",
        }),
      ),
    ]).toEqual([false, true, true, false, false]);
    // The chat model's endpoint can live on its vault credential alone, and a reviewer on that same
    // compatible provider with nothing of its own dials it either way: before the vault is read the
    // fields show too, since a missing endpoint is fixed in them.
    const compatible = {
      ...grounded({ provider: "openai-compatible", model: "local" }),
      provider: "openai-compatible" as const,
      credentialRef: "vault:1",
      baseURL: null,
    };
    expect([
      guardrailsChatModelShown(compatible),
      guardrailsChatModelShown(compatible, {
        parent: "https://modelo.example.com/v1",
      }),
    ]).toEqual([true, true]);
  });
});

// The bug it catches: a reviewer on the same keyless compatible provider inherits the parent's
// endpoint and no key, so a key-only reading hid the Base URL the health issue sent the operator to.
// One on another provider inherits nothing, keyless parent or not.
describe("guardrailsChatModelShown with a keyless parent", () => {
  test("the fields show for a reviewer inheriting the endpoint, not for one on another provider", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const keyless = (own: Partial<typeof on.factualGrounding>) => ({
      ...on,
      classifier: "decisions" as const,
      provider: "openai-compatible" as const,
      credentialRef: null,
      baseURL: null,
      factualGrounding: { ...on.factualGrounding, enabled: true, ...own },
    });
    expect([
      guardrailsChatModelShown(
        keyless({ provider: "openai-compatible", model: "local-judge" }),
      ),
      guardrailsChatModelShown(
        keyless({ provider: "anthropic", model: "claude-haiku-5-5" }),
      ),
    ]).toEqual([true, false]);
  });
});

describe("turn review rules in the form", () => {
  const RULE = {
    name: "promessa",
    pattern: "vou encaminhar",
    unlessTools: ["handoff_to_human"],
    note: "Chame a ferramenta.",
  };

  test("a rule is incomplete without its name or note, or with a pattern that cannot be stored", () => {
    expect([
      turnRulesIncomplete([]),
      turnRulesIncomplete([RULE, { ...RULE, unlessTools: [] }]),
      turnRulesIncomplete([RULE, { ...RULE, name: " " }]),
      turnRulesIncomplete([{ ...RULE, note: "" }]),
      turnRulesIncomplete([{ ...RULE, pattern: "" }]),
      turnRulesIncomplete([{ ...RULE, pattern: "a".repeat(501) }]),
      // A pattern this engine cannot compile is the server's to refuse: the field only warns.
      turnRulesIncomplete([{ ...RULE, pattern: "(" }]),
    ]).toEqual([false, false, true, true, true, true, false]);
  });

  // The bug it catches: the form read the stored rules through the browser's regex engine, so a
  // rule the server runs and this browser cannot compile left the form, and the next save of any
  // other setting removed it.
  test("a stored rule whose pattern this engine refuses stays in the form, and the runtime reader drops it", () => {
    const stored = { ...RULE, pattern: "(?<nome" };
    const settings = {
      guardrails: { enabled: true, turnReview: { rules: [RULE, stored] } },
    };
    expect(readGuardrailsFormState(settings).turnReview.rules).toEqual([
      RULE,
      stored,
    ]);
    expect(readGuardrailsConfig(settings).turnReview.rules).toEqual([RULE]);
    // What no engine would take is still dropped: no name, no pattern.
    expect(
      readGuardrailsFormState({
        guardrails: {
          turnReview: {
            rules: [
              { ...RULE, name: "" },
              { ...RULE, pattern: "" },
            ],
          },
        },
      }).turnReview.rules,
    ).toEqual([]);
  });

  test("taking the half-written rules out keeps the whole ones and the rest of the form", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const g = {
      ...on,
      turnReview: {
        ...on.turnReview,
        rules: [RULE, { ...RULE, pattern: "" }, { ...RULE, name: "" }],
      },
    };
    expect(withoutIncompleteTurnRules(g).turnReview.rules).toEqual([RULE]);
    expect(withoutIncompleteTurnRules(on)).toBe(on);
  });

  // The bug it catches: a saved rule whose pattern was mid-edit when the section was switched off
  // left the form, and the next save removed a protection the operator never deleted.
  test("a rule left incomplete goes back to its last whole version, and one that never had any leaves", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const other = { ...RULE, name: "outra" };
    let last = rememberTurnRules([], [RULE, other]);
    const edited = [{ ...RULE, pattern: "" }, other, { ...RULE, name: "" }];
    last = rememberTurnRules(last, edited);
    expect(last).toEqual([RULE, other, undefined]);
    const g = { ...on, turnReview: { ...on.turnReview, rules: edited } };
    expect(withoutIncompleteTurnRules(g, last).turnReview.rules).toEqual([
      RULE,
      other,
    ]);
  });

  // The bug it catches: a saved rule edited to a pattern the browser refuses, then the section
  // switched off. The draft stayed in the hidden block, the server refused it, and the operator
  // could not even save the switch.
  test("hiding the rules puts a pattern the browser refuses back to its last good version, and keeps a stored one", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    // Stored with a pattern this engine cannot compile: the server took it, so it is whole.
    const stored = { ...RULE, name: "do servidor", pattern: "(?<nome" };
    let last = storedWholeTurnRules([RULE, stored]);
    const edited = [
      { ...RULE, pattern: "(" },
      stored,
      { ...RULE, name: "nova", pattern: "(" },
    ];
    last = rememberTurnRules(last, edited);
    expect(last).toEqual([RULE, stored, undefined]);
    const g = { ...on, turnReview: { ...on.turnReview, rules: edited } };
    // On screen the draft holds no save: the server answers under the field.
    expect(turnRulesIncomplete(edited)).toBe(false);
    expect(withoutIncompleteTurnRules(g, last).turnReview.rules).toEqual([
      RULE,
      stored,
    ]);
    // What the SERVER refused goes back to what it holds, also a draft this browser compiles,
    // and a rule it never held leaves.
    const compiled = [
      { ...RULE, pattern: "a{3}" },
      { ...RULE, name: "nova" },
    ];
    expect(
      withoutIncompleteTurnRules(
        { ...on, turnReview: { ...on.turnReview, rules: compiled } },
        rememberTurnRules(storedWholeTurnRules([RULE]), compiled),
        { stored: storedWholeTurnRules([RULE]), refused: [true, true] },
      ).turnReview.rules,
    ).toEqual([RULE]);
    // The stored pattern left as it is, and the rule's other fields edited: the pattern was
    // accepted already, so the edit is kept, here and when the section is hidden.
    const renoted = { ...stored, note: "Outra orientação.", unlessTools: [] };
    const kept = rememberTurnRules(storedWholeTurnRules([stored]), [renoted]);
    expect(kept).toEqual([renoted]);
    expect(
      withoutIncompleteTurnRules(
        { ...on, turnReview: { ...on.turnReview, rules: [renoted] } },
        kept,
      ).turnReview.rules,
    ).toEqual([renoted]);
  });

  // The bug it catches: rules alone under the Decisions classifier asking for a chat model key that
  // nothing would use, and their turn running in the playground with no way to switch it off.
  test("rules alone need no chat model, and still make the playground's toggle usable", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const rulesOnly = {
      ...on,
      classifier: "decisions" as const,
      decisions: { ...on.decisions, credentialRef: null },
      credentialRef: null,
      turnReview: {
        ...on.turnReview,
        enabled: true,
        judge: false,
        rules: [RULE],
      },
    };
    const noRules = {
      ...rulesOnly,
      turnReview: { ...rulesOnly.turnReview, rules: [] },
    };
    expect([
      guardrailsChatModelShown(rulesOnly),
      guardrailsChatModelShown({
        ...rulesOnly,
        turnReview: { ...rulesOnly.turnReview, judge: true },
      }),
      playgroundGuardrailsUsable(rulesOnly),
      playgroundGuardrailsUsable(noRules),
    ]).toEqual([false, true, true, false]);
  });
});

describe("playgroundGuardrailsUsable", () => {
  // The bug it catches: a turn reviewer on the chat key while screening runs on Decisions calls out
  // on every write call and reply while the toggle that would skip it reads disabled.
  test("is usable when only the turn reviewer can call out", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    // Screening on Decisions with no key of its own, so only the reviewer can call out.
    const reviewer = {
      ...on,
      classifier: "decisions" as const,
      decisions: { ...on.decisions, credentialRef: null },
      provider: "anthropic" as const,
      credentialRef: "vault:3",
      turnReview: { ...on.turnReview, enabled: true, judge: true },
    };
    expect([
      playgroundGuardrailsUsable(reviewer),
      playgroundGuardrailsUsable({
        ...reviewer,
        turnReview: { ...reviewer.turnReview, enabled: false },
      }),
      playgroundGuardrailsUsable({ ...reviewer, credentialRef: null }),
    ]).toEqual([true, false, false]);
  });

  // The bug it catches: a grounding reviewer with its own key bills playground turns while the toggle
  // that would skip it reads disabled.
  test("is usable when only the factual-grounding reviewer has a key", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const fg = {
      ...on.factualGrounding,
      enabled: true,
      sourceTools: ["catalogo"],
      provider: "anthropic" as const,
      credentialRef: "vault:9",
    };
    expect([
      playgroundGuardrailsUsable({
        ...on,
        credentialRef: null,
        factualGrounding: fg,
      }),
      playgroundGuardrailsUsable({
        ...on,
        credentialRef: null,
        factualGrounding: { ...fg, sourceTools: [] },
      }),
      playgroundGuardrailsUsable({
        ...on,
        credentialRef: null,
        factualGrounding: {
          ...fg,
          provider: "openai-compatible" as const,
          credentialRef: null,
          baseURL: "http://revisor.local/v1",
        },
      }),
    ]).toEqual([true, false, true]);
  });

  // The bug it catches: a reviewer whose compatible endpoint lives on its credential read as
  // unusable, so the playground toggle was disabled while every turn still billed a review.
  test("reads the reviewer's endpoint from its credential, as the runtime does", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    const g = {
      ...on,
      credentialRef: null,
      factualGrounding: {
        ...on.factualGrounding,
        enabled: true,
        sourceTools: ["catalogo"],
        provider: "openai-compatible" as const,
        credentialRef: "vault:9",
        baseURL: null,
      },
    };
    expect([
      playgroundGuardrailsUsable(g),
      playgroundGuardrailsUsable(g, {
        guardrails: null,
        grounding: "http://revisor.local/v1",
      }),
    ]).toEqual([false, true]);
  });

  // The bug it catches: under hold with no credential every playground turn is held, while the
  // toggle that would switch moderation off reads disabled.
  test("is usable with a credential, or with none under hold, and never when off", () => {
    const on = readGuardrailsFormState({ guardrails: { enabled: true } });
    expect([
      playgroundGuardrailsUsable({ ...on, credentialRef: "vault:1" }),
      playgroundGuardrailsUsable({ ...on, credentialRef: null }),
      playgroundGuardrailsUsable({
        ...on,
        credentialRef: null,
        onFailure: "hold",
      }),
      playgroundGuardrailsUsable({
        ...on,
        enabled: false,
        onFailure: "hold",
      }),
      playgroundGuardrailsUsable({
        ...on,
        credentialRef: null,
        external: {
          url: "https://x.example/h",
          credentialRef: null,
          sendToolValues: true,
        },
      }),
    ]).toEqual([true, false, true, false, true]);
  });
});
