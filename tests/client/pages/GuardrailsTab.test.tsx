/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { GuardrailsTab } from "@/client/pages/agents/GuardrailsTab";
import {
  type LastWholeTurnRules,
  noTurnRuleRefusals,
  type TurnRuleRefusals,
} from "@/client/pages/agents/guardrailsFormState";
import type { GuardrailsRefusals } from "@/client/pages/agents/types";
import {
  CUSTOM_POLICY_MAX,
  GENERATION_PROMPT_MAX,
  GROUNDING_SCOPE_MAX,
  TEMPLATE_MESSAGE_MAX,
} from "@/modules/agents/text-caps";
import {
  GROUNDING_DEFAULT_SCOPE,
  GUARDRAILS_DEFAULTS,
  type GuardrailAction,
  type GuardrailsConfig,
  MAX_SOURCE_TOOLS,
  TURN_RULE_EXCUSING_TOOLS,
} from "@/modules/guardrails/settings";

// The template message is what the customer reads, and the `generated` action falls back to it
// whenever no replacement gets written: when the model returns none, and always when the relevance
// check is the one that tripped, since a reply that did not answer has nothing to rewrite. So the
// field is shown on `generated` too, where it is the message the customer receives.
//
// Every assertion reduces to a boolean or a string BEFORE expect: a failing expectation that holds
// a DOM node serializes a cyclic happy-dom tree and stalls the runner.
function renderWith(
  action: GuardrailAction,
  setGuardrails: (next: unknown) => void = () => {},
  over: Partial<GuardrailsConfig> = {},
): GuardrailsConfig {
  const config: GuardrailsConfig = {
    ...structuredClone(GUARDRAILS_DEFAULTS),
    enabled: true,
    ...over,
  };
  // Both directions, because the tab renders a block for each and the count below cannot tell them
  // apart: with only one switched, the other's template field would answer for it.
  config.input = { ...config.input, enabled: true, action };
  config.output = { ...config.output, enabled: true, action };
  render(
    <GuardrailsTab
      agentId=""
      guardrails={config}
      setGuardrails={setGuardrails as never}
      refusals={NO_REFUSALS}
      dirty={false}
      saving={false}
      onSave={() => {}}
      onDiscard={() => {}}
    />,
  );
  return config;
}

const templateFields = () =>
  screen.queryAllByText("Mensagem template").length +
  screen.queryAllByText("Template message").length;

// Nothing refused: every test here is about the form, not about a refusal landing on it.
const NO_REFUSALS: GuardrailsRefusals = {
  credential: null,
  decisionsCredential: null,
  customPolicy: null,
  inputTemplateMessage: null,
  outputTemplateMessage: null,
  outputGenerationPrompt: null,
  inputHandoffMessage: null,
  outputHandoffMessage: null,
  externalUrl: null,
  externalSecret: null,
  groundingCredential: null,
  groundingScope: null,
  turnRulePatterns: [],
};

// A field of the factual-grounding section, by its label. A picker answers to its group label and its
// own aria-label, so the first match is the control itself or its group.
const groundingField = (label: string): HTMLElement =>
  within(
    document.getElementById("gr-grounding") as HTMLElement,
  ).getAllByLabelText(label)[0] as HTMLElement;

describe("GuardrailsTab template message", () => {
  // The tab mounts a CredentialPicker, which loads over the network. Stubbing `globalThis.fetch`
  // rather than mocking the api module on purpose: `mock.module` is global to the process and leaks
  // into whatever else shares the worker.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    })) as unknown as typeof globalThis.fetch;

  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("is editable on the template action", () => {
    let next: GuardrailsConfig | undefined;
    const config = renderWith("template", (update) => {
      next = (update as (s: GuardrailsConfig) => GuardrailsConfig)(config);
    });
    const fields = screen.queryAllByLabelText(
      /^Template message/,
    ) as HTMLTextAreaElement[];
    expect(fields.map((f) => f.disabled)).toEqual([false, false]);
    // Each box writes its own direction, input first.
    const written = (["input", "output"] as const).map((dir, i) => {
      fireEvent.change(fields[i] as HTMLTextAreaElement, {
        target: { value: `nova ${dir}` },
      });
      return [next?.input.templateMessage, next?.output.templateMessage];
    });
    expect(written).toEqual([
      ["nova input", config.output.templateMessage],
      [config.input.templateMessage, "nova output"],
    ]);
  });

  test("is gone on silent, which sends nothing at all", () => {
    renderWith("silent");
    expect(templateFields()).toBe(0);
  });

  // NOTE: a hand-over says a person will continue, which is not what a refusal says, so it has its
  // own box and the template's is gone. Capped like every customer-facing line here.
  test("is replaced by the hand-over line on handoff", () => {
    renderWith("handoff");
    expect(templateFields()).toBe(0);
    const handoff = [
      ...screen.queryAllByLabelText(/^Message to the customer/),
      ...screen.queryAllByLabelText(/^Mensagem ao cliente/),
    ].map((f) => f.getAttribute("maxlength"));
    expect(handoff.length).toBe(2);
    expect(handoff.every((v) => v === String(TEMPLATE_MESSAGE_MAX))).toBe(true);
  });

  // The bug it catches: under hold the hand-over line is what a failed check sends, and with any
  // other violation action the operator could neither read nor change it.
  test("is shown beside the template under hold, since a check that cannot run sends it", () => {
    renderWith("template", () => {}, { onFailure: "hold" });
    const handoff = [
      ...screen.queryAllByLabelText(/^Message to the customer/),
      ...screen.queryAllByLabelText(/^Mensagem ao cliente/),
    ].length;
    expect([templateFields(), handoff]).toEqual([2, 2]);
  });

  // NOTE: the custom policy is clamped at CUSTOM_POLICY_MAX on read, so the field declares the cap
  // or an operator pasting a longer policy never learns the analysis carries only the first part.
  // Substring match: FormField puts the description inside the same <label>, so the accessible name
  // is "Custom policy Extra rules appended to every analysis." rather than the label alone.
  test("every clamped field on this tab declares its cap", () => {
    renderWith("generated");
    const caps = (labels: string[]) =>
      labels
        .flatMap((l) => screen.queryAllByLabelText(new RegExp(`^${l}`)))
        .map((f) => f.getAttribute("maxlength"));
    const policy = caps(["Custom policy", "Política personalizada"]);
    expect(policy.length > 0).toBe(true);
    expect(policy.every((v) => v === String(CUSTOM_POLICY_MAX))).toBe(true);
    // Both directions render one each, and the template message is what the CUSTOMER reads.
    const template = caps(["Template message", "Mensagem template"]);
    expect(template.length).toBe(2);
    expect(template.every((v) => v === String(TEMPLATE_MESSAGE_MAX))).toBe(
      true,
    );
    // ONE, not two: the guidance steers a replacement reply, and the input direction never writes
    // one (see src/modules/guardrails/analyze.ts), so offering the field there would be a control
    // that visibly does nothing.
    const generation = caps(["Generation guidance", "Orientação de geração"]);
    expect(generation.length).toBe(1);
    expect(generation.every((v) => v === String(GENERATION_PROMPT_MAX))).toBe(
      true,
    );
  });

  // The field is not merely absent on the input direction: the operator has to learn WHERE it went,
  // otherwise picking "generated" there looks like a feature that silently does nothing. The
  // template field is the place, because the template is what that direction actually sends.
  //
  // NOTE: it lives behind that field's `?` rather than under it: this field renders a server
  // refusal in the slot a description would occupy, so an inline explanation would be erased by the
  // very refusal it explains.
  test("the input direction says the template is always what gets sent", () => {
    renderWith("generated");
    expect(
      screen.queryAllByText(/SEMPRE isto que sai|ALWAYS what gets sent/).length,
    ).toBe(0);
    const help = screen
      .getAllByRole("button")
      .filter((b) =>
        /(Mostrar ajuda|Show help).*(Mensagem padrão|Template message)/.test(
          b.getAttribute("aria-label") ?? "",
        ),
      );
    expect(help.length).toBe(1);
    fireEvent.click(help[0] as HTMLElement);
    expect(
      screen.queryAllByText(/SEMPRE isto que sai|ALWAYS what gets sent/).length,
    ).toBe(1);
  });
});

// THE MARK ACTUALLY REACHING THE BOX.
//
// Where a refusal's path is edited and which channel the placement chooses are provable without a
// DOM; the last step is not: that the answer handed to a tab is rendered beside the control it is
// about. This tab is the one that can be mounted (the editor pulls auth, theme, toast and a live
// catalog), and its five fields are one of each shape the editor draws: a credential picker, a
// per-direction textarea, and a policy textarea.
describe("a refusal handed to the guardrails tab lands at its input", () => {
  // NOTE: the other describe in this file scopes its own cleanup, so this block needs one too:
  // without it the last render of the loop below survives into the next test, and the control that
  // asserts "none of it is on screen" reads the leftover (green alone, red in a full run).
  afterEach(() => cleanup());

  function renderRefused(refusals: GuardrailsRefusals): void {
    const config: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    config.input = { ...config.input, enabled: true, action: "template" };
    config.output = { ...config.output, enabled: true, action: "generated" };
    render(
      <GuardrailsTab
        agentId=""
        guardrails={config}
        setGuardrails={() => {}}
        refusals={refusals}
        dirty={false}
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
      />,
    );
  }

  test("the sentence is on screen once, for each field the tab draws", () => {
    for (const key of [
      "credential",
      "customPolicy",
      "inputTemplateMessage",
      "outputTemplateMessage",
      "outputGenerationPrompt",
    ] as const) {
      cleanup();
      const reason = `refused: ${key}`;
      renderRefused({ ...NO_REFUSALS, [key]: reason });
      expect([key, screen.queryAllByText(reason).length]).toEqual([key, 1]);
    }
  });

  test("with nothing refused the tab says none of it", () => {
    // NOTE: no field marks itself refused, whatever sentence a refusal would carry.
    renderRefused(NO_REFUSALS);
    expect(document.querySelectorAll('[aria-invalid="true"]').length).toBe(0);
    cleanup();
    renderRefused({ ...NO_REFUSALS, customPolicy: "x" });
    expect(document.querySelectorAll('[aria-invalid="true"]').length).toBe(1);
  });
});

// With a classification API judging, each check's threshold sits beside the check's own switch, in
// the direction the check is on, not in a list in the model card that the operator had to match by
// name. The value is one per check (stored once, used by both directions), so a check on in both
// directions draws two fields that must always show the same thing, keystroke by keystroke.
describe("GuardrailsTab thresholds beside their checks", () => {
  // Swapped in beforeAll and put back in afterAll, with the fetch captured when this block starts:
  // captured at collection time, it would be the stub the describe above installs at ITS collection,
  // and restoring that would leave a fake fetch in place for every file after this one in the worker.
  let previousFetch: typeof globalThis.fetch;
  beforeAll(() => {
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ entries: [] }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = previousFetch;
  });

  let saved: GuardrailsConfig | null = null;
  function Stateful({ initial }: { initial: GuardrailsConfig }) {
    const [g, setG] = useState(initial);
    saved = g;
    return (
      <GuardrailsTab
        agentId=""
        guardrails={g}
        setGuardrails={setG as never}
        refusals={NO_REFUSALS}
        dirty={false}
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
      />
    );
  }
  function mount(edit: (c: GuardrailsConfig) => void = () => {}) {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
      classifier: "decisions",
    };
    c.input = { ...c.input, enabled: true, action: "template" };
    c.output = { ...c.output, enabled: true, action: "template" };
    c.input.checks = { ...c.input.checks, toxicity: true, unsafeContent: true };
    c.output.checks = {
      toxicity: true,
      unsafeContent: false,
      competitorMentions: false,
      promptAdherence: true,
      answerRelevance: false,
    };
    edit(c);
    render(<Stateful initial={c} />);
  }
  const fields = (key: string) =>
    Array.from(
      document.querySelectorAll<HTMLInputElement>(
        `[data-testid="gr-threshold-${key}"]`,
      ),
    );
  const inSection = (id: string, key: string) =>
    document
      .getElementById(id)
      ?.querySelectorAll(`[data-testid="gr-threshold-${key}"]`).length ?? 0;

  test("each enabled check has its threshold in its own direction, and the model card has none", () => {
    mount();
    expect([
      inSection("gr-input", "toxicity"),
      inSection("gr-output", "toxicity"),
      inSection("gr-input", "unsafeContent"),
      inSection("gr-output", "unsafeContent"),
      inSection("gr-output", "promptAdherence"),
      inSection("gr-input", "promptAdherence"),
      fields("competitorMentions").length,
      document
        .getElementById("gr-model")
        ?.querySelectorAll('[data-testid^="gr-threshold-"]').length ?? -1,
    ]).toEqual([1, 1, 1, 0, 1, 0, 0, 0]);
  });

  // The bug it catches: the setting reachable by REST and MCP only, or a choice that never reaches state.
  test("the failure choice starts on pass and stores hold", () => {
    mount();
    const select = document.querySelector<HTMLSelectElement>(
      '[data-testid="gr-on-failure"]',
    );
    const before = select?.value ?? null;
    fireEvent.change(select as HTMLSelectElement, {
      target: { value: "hold" },
    });
    const after = document.querySelector<HTMLSelectElement>(
      '[data-testid="gr-on-failure"]',
    )?.value;
    expect([before, after]).toEqual(["pass", "hold"]);
  });

  // The bug it catches: an external check configurable only through REST and MCP.
  test("the external check section stores the URL and the tool-values switch", () => {
    mount();
    const url = document.querySelector<HTMLInputElement>(
      '[data-testid="gr-external-url"]',
    );
    fireEvent.change(url as HTMLInputElement, {
      target: { value: " https://check.example.com/hook " },
    });
    const toolValues = [
      ...screen.queryAllByRole("switch", { name: /Send tool values/ }),
      ...screen.queryAllByRole("switch", {
        name: /Enviar valores das ferramentas/,
      }),
    ][0];
    fireEvent.click(toolValues as HTMLElement);
    expect(saved?.external).toEqual({
      url: "https://check.example.com/hook",
      credentialRef: null,
      sendToolValues: false,
    });
  });

  // The bug it catches: the action and template the external check's block uses, hidden while the
  // built-in output screening is off and so impossible to set.
  test("with only the external check on, the output action and its messages stay editable", () => {
    mount((c) => {
      c.input = { ...c.input, enabled: false };
      c.output = { ...c.output, enabled: false };
      c.external = {
        url: "https://check.example.com/hook",
        credentialRef: null,
        sendToolValues: true,
      };
    });
    expect(templateFields()).toBe(1);
  });

  test("editing one direction's field shows the same text in the other, and stores one value", () => {
    mount();
    const [a, b] = fields("toxicity");
    fireEvent.change(a as HTMLInputElement, { target: { value: "0.65" } });
    expect([a?.value, b?.value]).toEqual(["0.65", "0.65"]);
    fireEvent.change(b as HTMLInputElement, { target: { value: "0.3" } });
    expect([a?.value, b?.value]).toEqual(["0.3", "0.3"]);
    expect(saved?.decisions.thresholds.toxicity).toBe(0.3);
  });

  test("an out-of-range value is shown clamped in both fields, as it is stored", () => {
    mount();
    const [a, b] = fields("toxicity");
    fireEvent.change(a as HTMLInputElement, { target: { value: "1.5" } });
    expect([a?.value, b?.value, saved?.decisions.thresholds.toxicity]).toEqual([
      "1",
      "1",
      1,
    ]);
    fireEvent.change(a as HTMLInputElement, { target: { value: "-0.2" } });
    expect([a?.value, b?.value, saved?.decisions.thresholds.toxicity]).toEqual([
      "0",
      "0",
      0,
    ]);
  });

  test("a value still being typed is kept as typed in both fields, and leaving draws the stored one", () => {
    mount((c) => {
      c.decisions.thresholds = { ...c.decisions.thresholds, toxicity: 0.8 };
    });
    const [a, b] = fields("toxicity");
    fireEvent.change(a as HTMLInputElement, { target: { value: "" } });
    const cleared = [a?.value, b?.value, saved?.decisions.thresholds.toxicity];
    fireEvent.blur(a as HTMLInputElement);
    expect([cleared, [a?.value, b?.value]]).toEqual([
      ["", "", 0.8],
      ["0.8", "0.8"],
    ]);
  });

  test("a check switched off in one direction keeps its field, and its value, in the other", () => {
    mount((c) => {
      c.decisions.thresholds = { ...c.decisions.thresholds, toxicity: 0.65 };
      c.input.checks = { ...c.input.checks, toxicity: false };
    });
    expect([
      inSection("gr-input", "toxicity"),
      inSection("gr-output", "toxicity"),
      fields("toxicity")[0]?.value,
    ]).toEqual([0, 1, "0.65"]);
  });

  test("with a language model judging there is no threshold anywhere", () => {
    mount((c) => {
      c.classifier = "chat";
    });
    expect(
      document.querySelectorAll('[data-testid^="gr-threshold-"]').length,
    ).toBe(0);
  });
});

// The conversation-context field keeps what was typed out of range on screen, and the form keeps its
// last valid number. A discard from the editor's own bar resets the form without passing through the
// tab, and the field must show the form again, not the text typed before it.
describe("GuardrailsTab conversation context", () => {
  let previousFetch: typeof globalThis.fetch;
  beforeAll(() => {
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ entries: [] }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = previousFetch;
  });

  let saved: GuardrailsConfig | null = null;
  function Stateful({ initial }: { initial: GuardrailsConfig }) {
    const [g, setG] = useState(initial);
    saved = g;
    return (
      <>
        <button type="button" onClick={() => setG(structuredClone(initial))}>
          reset-from-outside
        </button>
        <GuardrailsTab
          agentId=""
          guardrails={g}
          setGuardrails={setG as never}
          refusals={NO_REFUSALS}
          dirty={false}
          saving={false}
          onSave={() => {}}
          onDiscard={() => {}}
        />
      </>
    );
  }
  function mount() {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.input = { ...c.input, enabled: true, contextMessages: 4 };
    render(<Stateful initial={c} />);
  }
  const field = () =>
    document.querySelector<HTMLInputElement>(
      '[data-testid="gr-context-messages"]',
    );

  test("a number in range goes to the form; one out of range stays on screen only", () => {
    mount();
    fireEvent.change(field() as HTMLInputElement, { target: { value: "6" } });
    const valid = [field()?.value, saved?.input.contextMessages];
    fireEvent.change(field() as HTMLInputElement, { target: { value: "25" } });
    expect([valid, [field()?.value, saved?.input.contextMessages]]).toEqual([
      ["6", 6],
      ["25", 6],
    ]);
  });

  test("a reset that does not pass through the tab shows the form's value again", () => {
    mount();
    fireEvent.change(field() as HTMLInputElement, { target: { value: "25" } });
    fireEvent.click(screen.getByText("reset-from-outside"));
    expect([field()?.value, saved?.input.contextMessages]).toEqual(["4", 4]);
  });
});

// The factual-grounding section: the agent's own tools are offered as sources, the four actions are
// the ones offered, and what is picked is what the form will save.
describe("GuardrailsTab factual grounding", () => {
  let previousFetch: typeof globalThis.fetch;
  beforeAll(() => {
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      new Response(
        JSON.stringify(
          String(input).includes("/playground/tools")
            ? {
                tools: [
                  {
                    name: "set_labels",
                    description: "",
                    category: "native",
                    simulated: true,
                  },
                  {
                    name: "catalogo_ficticio",
                    description: "",
                    category: "code",
                    simulated: false,
                  },
                ],
              }
            : { entries: [] },
        ),
        { headers: { "content-type": "application/json" } },
      )) as unknown as typeof globalThis.fetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = previousFetch;
  });

  let saved: GuardrailsConfig | null = null;
  function Stateful({
    initial,
    maxToolCalls,
  }: {
    initial: GuardrailsConfig;
    maxToolCalls?: number;
  }) {
    const [g, setG] = useState(initial);
    saved = g;
    return (
      <GuardrailsTab
        agentId="7"
        guardrails={g}
        setGuardrails={setG as never}
        refusals={NO_REFUSALS}
        dirty={false}
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
        maxToolCalls={maxToolCalls}
      />
    );
  }

  test("the agent's tools are offered as sources, and a pick reaches the form", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    const toolSwitch = await screen.findByRole("switch", {
      name: "catalogo_ficticio",
    });
    fireEvent.click(toolSwitch);
    const action = document.querySelector<HTMLSelectElement>(
      '[data-testid="gr-grounding-action"]',
    );
    const offered = [...(action?.options ?? [])].map((o) => o.value);
    fireEvent.change(action as HTMLSelectElement, {
      target: { value: "revise" },
    });
    expect([
      offered,
      saved?.factualGrounding.sourceTools,
      saved?.factualGrounding.action,
    ]).toEqual([
      ["observe", "revise", "template", "handoff"],
      ["catalogo_ficticio"],
      "revise",
    ]);
    expect(screen.queryByRole("switch", { name: "set_labels" }) === null).toBe(
      true,
    );
  });

  test("the business scope is drawn with the default as its placeholder, capped, and an edit reaches the form", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    const scope = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="gr-grounding-scope"]',
    ) as HTMLTextAreaElement;
    expect([
      scope.value,
      scope.placeholder,
      scope.getAttribute("maxlength"),
    ]).toEqual(["", GROUNDING_DEFAULT_SCOPE, String(GROUNDING_SCOPE_MAX)]);
    fireEvent.change(scope, {
      target: { value: "Como pedir retorno é orientação geral." },
    });
    expect(saved?.factualGrounding.scopeGuidance).toBe(
      "Como pedir retorno é orientação geral.",
    );
  });

  test("a refusal of the business scope lands at its field", () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(
      <GuardrailsTab
        agentId="7"
        guardrails={c}
        setGuardrails={() => {}}
        refusals={{ ...NO_REFUSALS, groundingScope: "refused: scope" }}
        dirty={false}
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
      />,
    );
    expect(screen.queryAllByText("refused: scope").length).toBe(1);
  });

  test("at the limit of source tools a new one cannot be switched on, and one can still be taken out", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    const full = Array.from({ length: MAX_SOURCE_TOOLS }, (_, i) => `t${i}`);
    c.factualGrounding = {
      ...c.factualGrounding,
      enabled: true,
      sourceTools: full,
    };
    render(<Stateful initial={c} />);
    const extra = await screen.findByRole("switch", {
      name: "catalogo_ficticio",
    });
    fireEvent.click(extra);
    expect(saved?.factualGrounding.sourceTools).toEqual(full);
    fireEvent.click(screen.getByRole("switch", { name: "t0" }));
    expect(saved?.factualGrounding.sourceTools).toEqual(full.slice(1));
  });

  // The bug it catches: an endpoint set over REST for one provider kept after a switch, so the new
  // vendor's key and the review's contents go to the old server.
  test("switching the reviewer's provider drops the endpoint and the key of the old one", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = {
      ...c.factualGrounding,
      enabled: true,
      provider: "openai-compatible",
      model: "revisor",
      credentialRef: "vault:3",
      baseURL: "http://antigo.local/v1",
    };
    render(<Stateful initial={c} />);
    fireEvent.change(groundingField("Provider"), {
      target: { value: "openrouter" },
    });
    expect([
      saved?.factualGrounding.provider,
      saved?.factualGrounding.baseURL,
      saved?.factualGrounding.credentialRef,
    ]).toEqual(["openrouter", null, null]);
  });

  // The bug it catches: a keyless compatible reviewer the console cannot finish configuring, since
  // nothing there sets its endpoint.
  test("a compatible reviewer takes its endpoint in the section", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    fireEvent.change(groundingField("Provider"), {
      target: { value: "openai-compatible" },
    });
    fireEvent.change(groundingField("Base URL"), {
      target: { value: "http://revisor.local/v1" },
    });
    expect([
      saved?.factualGrounding.provider,
      saved?.factualGrounding.baseURL,
    ]).toEqual(["openai-compatible", "http://revisor.local/v1"]);
  });

  // The bug it catches: the reviewer's key and model hidden until a provider is picked, unlike every
  // other own-model section, which draws them inheriting from the model above.
  test("with nothing set the reviewer's fields are all drawn, inheriting the guardrails model", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    const provider = groundingField("Provider") as HTMLSelectElement;
    expect([
      provider.value,
      provider.options[0]?.textContent,
      !!groundingField("API key"),
      !!groundingField("Model"),
    ]).toEqual(["", "Same as the guardrails", true, true]);
  });

  // The bug it catches: a reviewer endpoint that is not a URL saved as typed, where every other
  // own-model section holds Save until it is fixed.
  test("a reviewer endpoint that is not a URL holds Save", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = {
      ...c.factualGrounding,
      enabled: true,
      provider: "openai-compatible",
    };
    function Dirty() {
      const [g, setG] = useState(c);
      return (
        <GuardrailsTab
          agentId="7"
          guardrails={g}
          setGuardrails={setG as never}
          refusals={NO_REFUSALS}
          dirty
          saving={false}
          onSave={() => {}}
          onDiscard={() => {}}
        />
      );
    }
    render(<Dirty />);
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.change(groundingField("Base URL"), {
      target: { value: "http://revisor.local/v1" },
    });
    const okHeld = (save as HTMLButtonElement).disabled;
    fireEvent.change(groundingField("Base URL"), {
      target: { value: "not a url" },
    });
    expect([okHeld, (save as HTMLButtonElement).disabled]).toEqual([
      false,
      true,
    ]);
  });

  // The bug it catches: a model picked while the provider still inherits is saved without one, and
  // then follows whatever provider the guardrails switch to later.
  test("picking the reviewer's model while it inherits pins the guardrails provider", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
      provider: "anthropic",
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    // The model field is a menu: open it, type a name, take the "Use" row.
    const trigger = within(
      document.getElementById("gr-grounding") as HTMLElement,
    ).getByRole("button", { name: /Model/ });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.change(await screen.findByLabelText("Search models…"), {
      target: { value: "claude-modelo-x" },
    });
    fireEvent.click(await screen.findByText('Use "claude-modelo-x"'));
    expect([
      saved?.factualGrounding.provider,
      saved?.factualGrounding.model,
    ]).toEqual(["anthropic", "claude-modelo-x"]);
  });

  test("template shows the Output template beside the action, and editing it edits that one", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.output = { ...c.output, enabled: false };
    c.factualGrounding = {
      ...c.factualGrounding,
      enabled: true,
      action: "template",
    };
    render(<Stateful initial={c} />);
    const box = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="gr-grounding-message"]',
    );
    fireEvent.change(box as HTMLTextAreaElement, {
      target: { value: "Não tenho essa informação." },
    });
    expect(saved?.output.templateMessage).toBe("Não tenho essa informação.");
  });

  // The bug it catches: the rewrite's switch and cap drawn for an action that never rewrites, or a
  // cap above the agent's turn limit reaching the form and the save (the limit, not a fixed 5, is the
  // ceiling: 8 is accepted under a limit of 8).
  test("revise shows the rewrite's switch and cap; the cap stops at the agent's turn limit", async () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = {
      ...c.factualGrounding,
      enabled: true,
      action: "template",
    };
    render(<Stateful initial={c} maxToolCalls={8} />);
    const toolsSwitch = () =>
      screen.queryByRole("switch", {
        name: /Deixar a reescrita consultar|Let the rewrite consult/,
      });
    const cap = () =>
      document.querySelector<HTMLInputElement>(
        '[data-testid="gr-grounding-revise-calls"]',
      );
    expect([toolsSwitch() === null, cap() === null]).toEqual([true, true]);
    fireEvent.change(
      document.querySelector<HTMLSelectElement>(
        '[data-testid="gr-grounding-action"]',
      ) as HTMLSelectElement,
      { target: { value: "revise" } },
    );
    expect(toolsSwitch()?.getAttribute("aria-checked")).toBe("true");
    fireEvent.change(cap() as HTMLInputElement, { target: { value: "8" } });
    fireEvent.change(cap() as HTMLInputElement, { target: { value: "9" } });
    expect(saved?.factualGrounding.reviseMaxToolCalls).toBe(8);
    expect(screen.getByText(/De 1 a 8,|From 1 to 8,/)).toBeTruthy();
    fireEvent.click(toolsSwitch() as HTMLElement);
    expect([saved?.factualGrounding.reviseWithTools, cap() === null]).toEqual([
      false,
      true,
    ]);
  });

  test("the reviewer's window takes up to 40 messages, past the input check's 20", () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    c.factualGrounding = { ...c.factualGrounding, enabled: true };
    render(<Stateful initial={c} />);
    const field = document.querySelector<HTMLInputElement>(
      '[data-testid="gr-grounding-context"]',
    ) as HTMLInputElement;
    expect([field.value, field.max]).toEqual(["24", "40"]);
    fireEvent.change(field, { target: { value: "40" } });
    fireEvent.change(field, { target: { value: "41" } });
    expect(saved?.factualGrounding.contextMessages).toBe(40);
  });

  test("off, the section shows only its switch", () => {
    const c: GuardrailsConfig = {
      ...structuredClone(GUARDRAILS_DEFAULTS),
      enabled: true,
    };
    render(<Stateful initial={c} />);
    expect(
      document.querySelector('[data-testid="gr-grounding-action"]') === null,
    ).toBe(true);
  });
});

describe("GuardrailsTab turn review rules", () => {
  afterEach(() => cleanup());

  let form: GuardrailsConfig | null = null;
  // `away`: the editor's other tabs. The draft and the rules' whole versions stay with the owner,
  // and the tab itself unmounts, as in AgentEditorPage.
  function Dirty({
    initial,
    refused = [],
  }: {
    initial: GuardrailsConfig;
    // The server's refusal of each rule's pattern, by place.
    refused?: (string | null)[];
  }) {
    const [g, setG] = useState(initial);
    const [away, setAway] = useState(false);
    const whole = useRef<LastWholeTurnRules>([]);
    form = g;
    if (away)
      return (
        <button type="button" onClick={() => setAway(false)}>
          back
        </button>
      );
    return (
      <>
        <button type="button" onClick={() => setAway(true)}>
          away
        </button>
        <GuardrailsTab
          wholeRules={whole}
          agentId=""
          guardrails={g}
          setGuardrails={setG as never}
          refusals={{ ...NO_REFUSALS, turnRulePatterns: refused }}
          dirty
          saving={false}
          onSave={() => {}}
          onDiscard={() => {}}
        />
      </>
    );
  }
  const reviewing = (): GuardrailsConfig => {
    const c = structuredClone(GUARDRAILS_DEFAULTS);
    return {
      ...c,
      enabled: true,
      turnReview: { ...c.turnReview, enabled: true },
    };
  };
  const at = (testId: string) =>
    document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
  const saveHeld = () =>
    (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
      .disabled;

  // The bug it catches: a rule saved half-written, which the server refuses with a path the operator
  // has to decode. A pattern this browser cannot compile only warns: the server's engine decides.
  test("a new rule holds Save until its fields are filled, and a pattern the browser refuses only warns", async () => {
    render(<Dirty initial={reviewing()} />);
    const before = saveHeld();
    fireEvent.click(at("gr-turn-rule-add"));
    const blank = saveHeld();
    fireEvent.change(at("gr-turn-rule-0-name"), {
      target: { value: "promessa" },
    });
    fireEvent.change(at("gr-turn-rule-0-note"), {
      target: { value: "Chame a ferramenta." },
    });
    fireEvent.change(at("gr-turn-rule-0-pattern"), { target: { value: "[" } });
    const invalid = saveHeld();
    const said = screen.queryAllByText(
      "This browser does not accept this expression. The server checks it when you save.",
    ).length;
    fireEvent.change(at("gr-turn-rule-0-pattern"), {
      target: { value: "vou (encaminhar|passar)" },
    });
    fireEvent.pointerDown(
      within(at("gr-turn-rule-0-tools")).getByRole("button", {
        name: "Unless one of these tools acted in the turn",
      }),
      { button: 0, ctrlKey: false },
    );
    const menu = await screen.findByRole("menu");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Hand off to human" }),
    );
    fireEvent.keyDown(menu, { key: "Escape" });
    expect([before, blank, invalid, said, saveHeld()]).toEqual([
      false,
      true,
      false,
      1,
      false,
    ]);
    expect(form?.turnReview.rules).toEqual([
      {
        name: "promessa",
        pattern: "vou (encaminhar|passar)",
        unlessTools: ["handoff_to_human"],
        note: "Chame a ferramenta.",
      },
    ]);
  });

  test("a rule is taken out by its own button, and an emptied tool list is stored as none", () => {
    const c = reviewing();
    c.turnReview.rules = [
      { name: "a", pattern: "a", unlessTools: ["handoff_to_human"], note: "n" },
      { name: "b", pattern: "b", unlessTools: [], note: "n" },
    ];
    render(<Dirty initial={c} />);
    fireEvent.click(
      within(at("gr-turn-rule-0-tools")).getByRole("button", {
        name: "Remove",
      }),
    );
    const cleared = form?.turnReview.rules[0]?.unlessTools;
    fireEvent.click(at("gr-turn-rule-0-remove"));
    expect([cleared, form?.turnReview.rules.map((r) => r.name)]).toEqual([
      [],
      ["b"],
    ]);
  });

  test("the model reviewer has its own switch, on by default, and the rules do not depend on it", () => {
    render(<Dirty initial={reviewing()} />);
    const judge = document.getElementById("gr-turn-review-judge");
    const on = judge?.getAttribute("aria-checked");
    fireEvent.click(judge as HTMLElement);
    expect([
      on,
      form?.turnReview.judge,
      at("gr-turn-rule-add") !== null,
    ]).toEqual(["true", false, true]);
  });

  // The bug it catches: a half-written rule hidden by switching the section off still went in the
  // save, which the server refused whole, edits of the other tabs included, with nothing on screen
  // to fix.
  test("switching turn review or the guardrails off takes a half-written rule out, and keeps a whole one", () => {
    const whole = { name: "a", pattern: "a", unlessTools: [], note: "n" };
    const c = reviewing();
    c.turnReview.rules = [whole];
    render(<Dirty initial={c} />);
    fireEvent.click(at("gr-turn-rule-add"));
    const held = saveHeld();
    const section = document.getElementById("gr-turn-review") as HTMLElement;
    fireEvent.click(within(section).getAllByRole("switch")[0] as HTMLElement);
    const afterReview = [form?.turnReview.rules, saveHeld()];
    cleanup();
    render(<Dirty initial={c} />);
    fireEvent.click(at("gr-turn-rule-add"));
    fireEvent.click(screen.getAllByRole("switch")[0] as HTMLElement);
    expect([held, afterReview, form?.enabled, form?.turnReview.rules]).toEqual([
      true,
      [[whole], false],
      false,
      [whole],
    ]);
  });

  // The bug it catches: a saved rule mid-edit when the section was switched off left the form, and
  // the save removed a protection nobody deleted. Kept by place, so a removal above must not shift it.
  test("a saved rule mid-edit goes back to what it was when the section is switched off, also after a removal above it", () => {
    const first = { name: "a", pattern: "a", unlessTools: [], note: "n" };
    const second = { name: "b", pattern: "b", unlessTools: [], note: "n" };
    const c = reviewing();
    c.turnReview.rules = [first, second];
    render(<Dirty initial={c} />);
    fireEvent.click(at("gr-turn-rule-0-remove"));
    fireEvent.change(at("gr-turn-rule-0-pattern"), { target: { value: "" } });
    const held = saveHeld();
    const section = document.getElementById("gr-turn-review") as HTMLElement;
    fireEvent.click(within(section).getAllByRole("switch")[0] as HTMLElement);
    expect([held, form?.turnReview.rules, saveHeld()]).toEqual([
      true,
      [second],
      false,
    ]);
  });

  // The bug it catches: the whole versions kept in the tab, which unmounts on a tab switch, so an
  // edit left invalid, a visit to another tab and the switch turned off deleted the saved rule.
  test("a saved rule mid-edit survives a visit to another tab before the section is switched off", () => {
    const saved = { name: "a", pattern: "a", unlessTools: [], note: "n" };
    const c = reviewing();
    c.turnReview.rules = [saved];
    render(<Dirty initial={c} />);
    fireEvent.change(at("gr-turn-rule-0-pattern"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "away" }));
    fireEvent.click(screen.getByRole("button", { name: "back" }));
    const section = document.getElementById("gr-turn-review") as HTMLElement;
    fireEvent.click(within(section).getAllByRole("switch")[0] as HTMLElement);
    expect(form?.turnReview.rules).toEqual([saved]);
  });

  // The bug it catches: a pattern this browser compiles and the server refuses. The refusal was
  // shown nowhere near the rule, and with the section then switched off the refused draft stayed
  // in the hidden block, so not even the switch could be saved.
  test("a pattern the server refused is said under its field, and hiding the rules puts back what the server holds", () => {
    const saved = { name: "a", pattern: "a", unlessTools: [], note: "n" };
    const fresh = { name: "b", pattern: "b{2}", unlessTools: [], note: "n" };
    const c = reviewing();
    c.turnReview.rules = [saved];
    render(
      <Dirty
        initial={c}
        refused={["O servidor recusou este padrão.", "E este também."]}
      />,
    );
    // The draft the server refused, and a rule it never held.
    fireEvent.change(at("gr-turn-rule-0-pattern"), {
      target: { value: "a{3}" },
    });
    fireEvent.click(at("gr-turn-rule-add"));
    for (const [field, value] of Object.entries({
      name: fresh.name,
      note: fresh.note,
      pattern: fresh.pattern,
    }))
      fireEvent.change(at(`gr-turn-rule-1-${field}`), { target: { value } });
    expect(
      screen.queryAllByText("O servidor recusou este padrão."),
    ).toHaveLength(1);
    expect(at("gr-turn-rule-0-pattern").getAttribute("aria-invalid")).toBe(
      "true",
    );
    const section = document.getElementById("gr-turn-review") as HTMLElement;
    fireEvent.click(within(section).getAllByRole("switch")[0] as HTMLElement);
    expect(form?.turnReview.rules).toEqual([saved]);
  });

  // The bug it catches: the refusal was kept by the rule's place, so removing a rule above it
  // left the refused one unmarked, and hiding the section then kept its refused pattern.
  test("the server's refusal of a pattern follows its rule when one above it is removed", () => {
    const first = { name: "a", pattern: "a", unlessTools: [], note: "n" };
    const second = { name: "b", pattern: "b", unlessTools: [], note: "n" };
    const c = reviewing();
    c.turnReview.rules = [first, { ...second, pattern: "b{3}" }];
    function Refused() {
      const [g, setG] = useState(c);
      const [away, setAway] = useState(false);
      const stored = useRef<LastWholeTurnRules>([first, second]);
      const rows = useRef<TurnRuleRefusals>(noTurnRuleRefusals());
      form = g;
      if (away)
        return (
          <button type="button" onClick={() => setAway(false)}>
            back
          </button>
        );
      // The editor names the refusal by place and by the value it was said of: once the rules
      // move, the place it named holds nothing that was refused.
      const refused = g.turnReview.rules.map((r, i) =>
        i === 1 && r.pattern === "b{3}"
          ? "O servidor recusou este padrão."
          : null,
      );
      return (
        <>
          <button type="button" onClick={() => setAway(true)}>
            away
          </button>
          <GuardrailsTab
            agentId=""
            guardrails={g}
            setGuardrails={setG as never}
            refusals={{ ...NO_REFUSALS, turnRulePatterns: refused }}
            storedRules={stored}
            ruleRefusals={rows}
            dirty
            saving={false}
            onSave={() => {}}
            onDiscard={() => {}}
          />
        </>
      );
    }
    render(<Refused />);
    fireEvent.click(at("gr-turn-rule-0-remove"));
    expect(form?.turnReview.rules.map((r) => r.name)).toEqual(["b"]);
    expect(
      screen.queryAllByText("O servidor recusou este padrão."),
    ).toHaveLength(1);
    // Kept beside the draft, so a visit to another tab does not lose it: by then the editor's
    // own refusal names a place this rule no longer has.
    fireEvent.click(screen.getByRole("button", { name: "away" }));
    fireEvent.click(screen.getByRole("button", { name: "back" }));
    expect(
      screen.queryAllByText("O servidor recusou este padrão."),
    ).toHaveLength(1);
    const section = document.getElementById("gr-turn-review") as HTMLElement;
    fireEvent.click(within(section).getAllByRole("switch")[0] as HTMLElement);
    // Back to the version the server holds of THAT rule, which moved with it.
    expect(form?.turnReview.rules).toEqual([second]);
  });

  // The bug it catches: the tab asked for the agent's toolset (which builds it, MCP servers
  // included) whenever turn review was on, for a picker that reads a fixed list.
  // The rules' picker puts the agent's own tools first, so turn review alone asks for the agent's
  // tools, once.
  test("turn review alone asks for the agent's tools once", async () => {
    const asked: string[] = [];
    const previous = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response(JSON.stringify({ tools: [], entries: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    try {
      const c = reviewing();
      c.turnReview.rules = [
        { name: "a", pattern: "a", unlessTools: [], note: "n" },
      ];
      const noop = () => {};
      // A saved agent's id: with none the tab asks for no catalog whatever is on.
      const tab = (g: GuardrailsConfig) => (
        <GuardrailsTab
          agentId="7"
          guardrails={g}
          setGuardrails={noop as never}
          refusals={NO_REFUSALS}
          dirty={false}
          saving={false}
          onSave={noop}
          onDiscard={noop}
        />
      );
      render(tab(c));
      await new Promise((r) => setTimeout(r, 20));
      expect(asked.filter((u) => u.includes("/playground/tools")).length).toBe(
        1,
      );
    } finally {
      globalThis.fetch = previous;
    }
  });

  // The bug it catches: the editor asked for an API key on a configuration whose only check is
  // the rules, which run on no model.
  test("a rules-only configuration is not asked for an API key, and the model reviewer is", async () => {
    const ASK = "Select an API key to use this feature.";
    const previous = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ entries: [], tools: [] }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    try {
      const c = reviewing();
      c.input.enabled = false;
      c.output.enabled = false;
      c.turnReview.judge = false;
      c.turnReview.rules = [
        { name: "a", pattern: "a", unlessTools: [], note: "n" },
      ];
      render(<Dirty initial={c} />);
      // The picker says it only once the vault answered.
      await new Promise((r) => setTimeout(r, 30));
      const rulesOnly = screen.queryAllByText(ASK).length;
      fireEvent.click(
        document.getElementById("gr-turn-review-judge") as HTMLElement,
      );
      await waitFor(() => expect(screen.queryAllByText(ASK).length).toBe(1));
      expect(rulesOnly).toBe(0);
      // The same under the Decisions classifier, whose key is the screening's alone.
      cleanup();
      render(<Dirty initial={{ ...c, classifier: "decisions" }} />);
      await new Promise((r) => setTimeout(r, 30));
      const idle = screen.queryAllByText(ASK).length;
      cleanup();
      render(
        <Dirty
          initial={{
            ...c,
            classifier: "decisions",
            output: { ...c.output, enabled: true },
          }}
        />,
      );
      await waitFor(() => expect(screen.queryAllByText(ASK).length).toBe(1));
      expect(idle).toBe(0);
    } finally {
      globalThis.fetch = previous;
    }
  });

  // Any product tool that says whether its call acted can excuse a rule, so the field is a choice of
  // those, several at once, never a free text.
  test("the tool field offers the product's tools by their names, several at once, and nothing else", async () => {
    const c = reviewing();
    c.turnReview.rules = [
      { name: "a", pattern: "a", unlessTools: [], note: "n" },
    ];
    render(<Dirty initial={c} />);
    fireEvent.pointerDown(
      within(at("gr-turn-rule-0-tools")).getByRole("button", {
        name: "Unless one of these tools acted in the turn",
      }),
      { button: 0, ctrlKey: false },
    );
    const menu = await screen.findByRole("menu");
    const offered = within(menu)
      .getAllByRole("menuitem")
      .map((o) => o.textContent);
    // Each tool by the name the tools screen gives it, never the identifier, and no free text.
    expect([
      offered.length,
      offered.includes("Hand off to human"),
      offered.includes("Create event"),
      offered.some((o) => o?.includes("skip_reply")),
      within(menu).queryByText(/Use "/),
    ]).toEqual([TURN_RULE_EXCUSING_TOOLS.length, true, true, false, null]);
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Update event" }),
    );
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Hand off to human" }),
    );
    expect(form?.turnReview.rules[0]?.unlessTools).toEqual([
      "calendar_update_event",
      "handoff_to_human",
    ]);
  });

  // A rule names an operator's tool by its ref, and its chip says what became of that tool: one that
  // stopped saying when it acted, one deleted, or nothing to say yet while the list is unreadable.
  test("the account's declared tools are offered by ref under their own heading, and a stored ref says what became of its tool", async () => {
    const previous = globalThis.fetch;
    let failing = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/v1/tools" && failing)
        return new Response("{}", { status: 500 });
      return new Response(
        JSON.stringify({
          entries: [],
          tools:
            path === "/api/v1/tools"
              ? [
                  {
                    id: "5",
                    label: "Registra pedido",
                    actedWhen: { path: "id" },
                  },
                  { id: "6", label: "Consulta pedido", actedWhen: null },
                ]
              : [],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;
    try {
      const c = reviewing();
      c.turnReview.rules = [
        {
          name: "a",
          pattern: "a",
          unlessTools: ["http:6", "http:9"],
          note: "n",
        },
      ];
      render(<Dirty initial={c} />);
      const chips = () => at("gr-turn-rule-0-tools").textContent ?? "";
      await waitFor(() => expect(chips()).toContain("tool deleted"));
      const drawn = chips();
      fireEvent.pointerDown(
        within(at("gr-turn-rule-0-tools")).getByRole("button", {
          name: "Unless one of these tools acted in the turn",
        }),
        { button: 0, ctrlKey: false },
      );
      const menu = await screen.findByRole("menu");
      const heading = within(menu).queryByText("Your tools") !== null;
      const offeredOff = within(menu).queryByRole("menuitem", {
        name: /Consulta pedido/,
      });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Registra pedido" }),
      );
      expect([
        drawn.includes("Consulta pedido"),
        drawn.includes("does not say when it acted"),
        drawn.includes("Unknown tool"),
        heading,
        offeredOff,
        form?.turnReview.rules[0]?.unlessTools,
      ]).toEqual([
        true,
        true,
        true,
        true,
        null,
        ["http:6", "http:9", "http:5"],
      ]);

      // The list unreadable: the chips keep the refs and say only that.
      cleanup();
      failing = true;
      render(<Dirty initial={c} />);
      await waitFor(() =>
        expect(chips()).toContain("could not load your tools"),
      );
      expect(chips().includes("tool deleted")).toBe(false);
    } finally {
      globalThis.fetch = previous;
    }
  });
});

describe("GuardrailsTab chat model base URL", () => {
  const LOCAL = "http://127.0.0.1:18870/v1";
  const CRED = "http://127.0.0.1:18871/v1";
  let previousFetch: typeof globalThis.fetch;
  let modelLists: { baseURL?: string; credentialRef?: string }[] = [];
  beforeAll(() => {
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input).includes("/models/list")) {
        modelLists.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ models: [] }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ entries: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
  });
  afterEach(() => {
    cleanup();
    modelLists = [];
  });
  afterAll(() => {
    globalThis.fetch = previousFetch;
  });

  let saved: GuardrailsConfig | null = null;
  function Stateful({
    initial,
    credBaseUrl = null,
  }: {
    initial: GuardrailsConfig;
    credBaseUrl?: string | null;
  }) {
    const [g, setG] = useState(initial);
    saved = g;
    return (
      <GuardrailsTab
        agentId="7"
        guardrails={g}
        setGuardrails={setG as never}
        refusals={NO_REFUSALS}
        dirty
        saving={false}
        onSave={() => {}}
        onDiscard={() => {}}
        guardrailsCredBaseUrl={credBaseUrl}
      />
    );
  }
  const modelCard = () => document.getElementById("gr-model") as HTMLElement;
  const baseUrlField = () =>
    within(modelCard()).queryAllByLabelText("Base URL")[0] as
      | HTMLInputElement
      | undefined;
  const chat = (over: Partial<GuardrailsConfig> = {}): GuardrailsConfig => ({
    ...structuredClone(GUARDRAILS_DEFAULTS),
    enabled: true,
    output: { ...GUARDRAILS_DEFAULTS.output, enabled: true },
    ...over,
  });
  const saveDisabled = () =>
    (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
      .disabled;

  // The bug it catches: a keyless compatible guardrails model the console cannot finish, since
  // nothing in the tab sets its endpoint.
  test("a compatible model takes its endpoint in the card, stored as typed", () => {
    render(<Stateful initial={chat({ provider: "openai-compatible" })} />);
    fireEvent.change(baseUrlField() as HTMLInputElement, {
      target: { value: `${LOCAL}/` },
    });
    expect([saved?.baseURL, saveDisabled()]).toEqual([`${LOCAL}/`, false]);
  });

  test("a keyed vendor with nothing stored draws no Base URL", () => {
    render(<Stateful initial={chat({ provider: "openai" })} />);
    expect(baseUrlField() === undefined).toBe(true);
  });

  // The bug it catches: the model list asked of the typed host while the field shows, and the
  // runtime dials, the credential's.
  test("a credential's endpoint is shown read-only, and the model list asks that host", async () => {
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          credentialRef: "vault:3",
          baseURL: LOCAL,
        })}
        credBaseUrl={CRED}
      />,
    );
    const field = baseUrlField() as HTMLInputElement;
    await waitFor(() => expect(modelLists.length > 0).toBe(true));
    expect([
      field.value,
      field.disabled,
      modelLists.map((b) => b.baseURL),
      !!within(modelCard()).queryByText("Defined by the selected credential."),
    ]).toEqual([CRED, true, [CRED], true]);
  });

  // The bug it catches: an invalid URL hidden under a credential's, which the server then refuses
  // on every save with nothing on screen to fix.
  test("an endpoint that is not http(s) stays editable under its error while a credential takes over", () => {
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          credentialRef: "vault:3",
          baseURL: "not-a-url",
        })}
        credBaseUrl={CRED}
      />,
    );
    const field = baseUrlField() as HTMLInputElement;
    const before = [field.value, field.disabled, saveDisabled()];
    fireEvent.change(field, { target: { value: "" } });
    const after = baseUrlField() as HTMLInputElement;
    expect([before, [after.value, after.disabled, saveDisabled()]]).toEqual([
      ["not-a-url", false, false],
      [CRED, true, false],
    ]);
  });

  // The bug it catches: correcting the invalid URL one keystroke at a time locked the field at the
  // first prefix that parsed (`https://g`), showing the credential's URL over the half-typed draft,
  // which removing the credential later put in effect.
  test("a URL corrected under a credential stays editable until the operator leaves the field", () => {
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          credentialRef: "vault:3",
          baseURL: "not-a-url",
        })}
        credBaseUrl={CRED}
      />,
    );
    const field = baseUrlField() as HTMLInputElement;
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "https://g" } });
    const typing = baseUrlField() as HTMLInputElement;
    const midway = [typing.value, typing.disabled];
    fireEvent.change(typing, { target: { value: LOCAL } });
    fireEvent.blur(baseUrlField() as HTMLInputElement);
    const left = baseUrlField() as HTMLInputElement;
    expect([midway, [left.value, left.disabled, saved?.baseURL]]).toEqual([
      ["https://g", false],
      [CRED, true, LOCAL],
    ]);
  });

  // The bug it catches: under Decisions with turn review off, a factual-grounding reviewer with a
  // model of its own on the same keyless compatible provider runs on the guardrails endpoint, and
  // the health issue for a missing one pointed at this card while its Base URL field was hidden.
  test("the endpoint shows when factual grounding inherits it from a keyless model", () => {
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          classifier: "decisions",
          factualGrounding: {
            ...GUARDRAILS_DEFAULTS.factualGrounding,
            enabled: true,
            provider: "openai-compatible",
            model: "local-judge",
          },
        })}
      />,
    );
    expect(baseUrlField() !== undefined).toBe(true);
  });

  // The bug it catches: a URL loaded for one provider kept after a switch, or the credential's
  // URL written into the field the operator never typed in.
  test("switching provider clears the stored endpoint and never stores the credential's", () => {
    render(
      <Stateful
        initial={chat({ provider: "openai-compatible", baseURL: LOCAL })}
      />,
    );
    fireEvent.change(
      within(modelCard()).getAllByLabelText("Provider")[0] as HTMLElement,
      {
        target: { value: "openrouter" },
      },
    );
    const first = saved?.baseURL;
    cleanup();
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          credentialRef: "vault:3",
        })}
        credBaseUrl={CRED}
      />,
    );
    fireEvent.change(
      within(modelCard()).getAllByLabelText("Provider")[0] as HTMLElement,
      {
        target: { value: "openrouter" },
      },
    );
    expect([first, saved?.baseURL, saved?.credentialRef]).toEqual([
      null,
      null,
      null,
    ]);
  });

  // The bug it catches: an endpoint shown as the one in effect on an adapter that never sends it,
  // or hidden so nothing says the screening goes to the vendor's own host.
  test("a credential's endpoint on a provider that does not send it is shown as not sent", async () => {
    render(
      <Stateful
        initial={chat({ provider: "openai", credentialRef: "vault:3" })}
        credBaseUrl={CRED}
      />,
    );
    const field = baseUrlField() as HTMLInputElement;
    await waitFor(() => expect(modelLists.length > 0).toBe(true));
    const card = within(modelCard());
    expect([
      field.value,
      field.disabled,
      !!card.queryByText(/does not send a base URL/),
      !!card.queryByText("Defined by the selected credential."),
      modelLists.map((b) => b.baseURL ?? null),
    ]).toEqual([CRED, true, true, false, [null]]);
  });

  // The bug it catches: a keyless compatible model that lists no models, since the picker asked
  // for a credential first.
  test("a keyless compatible model lists models from the typed endpoint", async () => {
    render(
      <Stateful
        initial={chat({ provider: "openai-compatible", baseURL: LOCAL })}
      />,
    );
    await waitFor(() => expect(modelLists.length > 0).toBe(true));
    expect(modelLists.map((b) => [b.baseURL, b.credentialRef ?? null])).toEqual(
      [[LOCAL, null]],
    );
  });

  // The bug it catches: the last good endpoint kept by the tab alone, lost when another editor tab
  // unmounts it while the draft survives, so the hidden draft refuses the next save.
  test("the last good endpoint outlives the tab, with the draft", () => {
    const good = { current: LOCAL as string | null };
    // The stored endpoint outlives the tab too, as the editor holds it: remounted with the draft,
    // the tab would otherwise take the draft for the stored value.
    const stored = { current: LOCAL as string | null };
    let show: (v: boolean) => void = () => {};
    function Parent() {
      const [g, setG] = useState(
        chat({ provider: "openai-compatible", baseURL: LOCAL }),
      );
      const [shown, setShown] = useState(true);
      show = setShown;
      saved = g;
      return shown ? (
        <GuardrailsTab
          agentId="7"
          guardrails={g}
          setGuardrails={setG as never}
          refusals={NO_REFUSALS}
          dirty
          saving={false}
          onSave={() => {}}
          onDiscard={() => {}}
          goodBaseUrl={good}
          storedBaseUrl={stored}
        />
      ) : null;
    }
    render(<Parent />);
    fireEvent.change(baseUrlField() as HTMLInputElement, {
      target: { value: "http//incompleto" },
    });
    act(() => show(false));
    act(() => show(true));
    fireEvent.click(screen.getByRole("switch", { name: "Enable guardrails" }));
    expect(saved?.baseURL).toBe(LOCAL);
  });

  // The bug it catches: backspacing through the endpoint recorded every prefix that still parsed
  // (`https://j`) as the one to go back to, so switching the guardrails off mid-edit restored, and
  // saved, a host the operator never chose.
  test("a field left mid-edit goes back to the endpoint before the edit, not a prefix of it", () => {
    const JUDGE = "https://judge.example/v1";
    render(
      <Stateful
        initial={chat({ provider: "openai-compatible", baseURL: JUDGE })}
      />,
    );
    fireEvent.focus(baseUrlField() as HTMLInputElement);
    for (const value of ["https://j", "https:/"])
      fireEvent.change(baseUrlField() as HTMLInputElement, {
        target: { value },
      });
    fireEvent.blur(baseUrlField() as HTMLInputElement);
    fireEvent.click(screen.getByRole("switch", { name: "Enable guardrails" }));
    expect(saved?.baseURL).toBe(JUDGE);
  });

  // The bug it catches: a stored legacy URL typed back after a valid one was read as a refused
  // draft, so switching the guardrails off replaced it with the URL the operator had discarded.
  test("a stored legacy URL put back stays when the field leaves the screen", () => {
    render(
      <Stateful
        initial={chat({ provider: "openai-compatible", baseURL: "llama:8080" })}
      />,
    );
    for (const value of ["https://ok.example/v1", "llama:8080"]) {
      fireEvent.focus(baseUrlField() as HTMLInputElement);
      fireEvent.change(baseUrlField() as HTMLInputElement, {
        target: { value },
      });
      fireEvent.blur(baseUrlField() as HTMLInputElement);
    }
    fireEvent.click(screen.getByRole("switch", { name: "Enable guardrails" }));
    expect(saved?.baseURL).toBe("llama:8080");
  });

  // The bug it catches: clearing a stored OpenRouter endpoint to type its replacement unmounted the
  // field, since it showed only while it held text, and the new address could not be typed.
  test("a cleared endpoint stays on screen while the operator types its replacement", () => {
    const GW = "https://gw.example/api/v1";
    render(
      <Stateful
        initial={chat({
          provider: "openrouter",
          baseURL: "https://openrouter.ai/api/v1",
        })}
      />,
    );
    fireEvent.focus(baseUrlField() as HTMLInputElement);
    fireEvent.change(baseUrlField() as HTMLInputElement, {
      target: { value: "" },
    });
    const cleared = baseUrlField() !== undefined;
    if (cleared) {
      fireEvent.change(baseUrlField() as HTMLInputElement, {
        target: { value: GW },
      });
      fireEvent.blur(baseUrlField() as HTMLInputElement);
    }
    expect([cleared, saved?.baseURL]).toEqual([true, GW]);
  });

  // The bug it catches: a URL stored before the http(s) check held every save of the tab, though
  // the server takes it back unchanged; only a value the operator typed holds it.
  test("a stored legacy URL keeps its error without holding the save, a newly typed one holds it", () => {
    render(
      <Stateful
        initial={chat({
          provider: "openai-compatible",
          baseURL: " llama:8080 ",
        })}
      />,
    );
    const card = within(modelCard());
    const before = [
      saveDisabled(),
      !!card.queryByText("Must be a valid http(s) URL."),
    ];
    fireEvent.change(baseUrlField() as HTMLInputElement, {
      target: { value: "llama:9090" },
    });
    expect([before, saveDisabled()]).toEqual([[false, true], true]);
  });

  // The bug it catches: a draft the server refuses left in a field that leaves the screen, so every
  // later save of the tab is refused with nothing on screen to fix.
  test("a refused draft goes back to the last good endpoint when the field leaves the screen", () => {
    render(
      <Stateful
        initial={chat({ provider: "openai-compatible", baseURL: LOCAL })}
      />,
    );
    fireEvent.change(baseUrlField() as HTMLInputElement, {
      target: { value: "http//incompleto" },
    });
    const typed = saved?.baseURL;
    fireEvent.click(screen.getByRole("switch", { name: "Enable guardrails" }));
    expect([typed, saved?.baseURL, saveDisabled()]).toEqual([
      "http//incompleto",
      LOCAL,
      false,
    ]);
  });
});
