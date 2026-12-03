import { describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { playgroundGuardrailsUsable } from "@/client/pages/agents/guardrailsFormState";
import { computeConfigIssues } from "@/modules/agents/config-health";
import { BEHAVIOR_PATCH_SHAPE } from "@/modules/agents/settings-schema";
import {
  buildGuardrailGate,
  type GuardrailReport,
} from "@/modules/guardrails/gate";
import {
  GUARDRAILS_DEFAULTS,
  type GuardrailsConfig,
  guardrailsHealthInput,
  resolveGuardrailsChatModel,
} from "@/modules/guardrails/settings";
import { guardrailModel } from "../utils/scripted-models";

// The guardrails chat model on an OpenAI-compatible endpoint that needs no key (a local vLLM or
// Ollama): every reader asks the same question, and a configured credential that did not resolve
// is still a missing key.

const LOCAL = "http://127.0.0.1:18870/v1";

function cfg(over: Partial<GuardrailsConfig> = {}): GuardrailsConfig {
  return {
    ...structuredClone(GUARDRAILS_DEFAULTS),
    enabled: true,
    output: { ...GUARDRAILS_DEFAULTS.output, enabled: true },
    ...over,
  };
}

const keyless = (over: Partial<GuardrailsConfig> = {}) =>
  cfg({
    provider: "openai-compatible",
    model: "gr-judge",
    credentialRef: null,
    baseURL: LOCAL,
    ...over,
  });

describe("resolveGuardrailsChatModel", () => {
  const rows: {
    name: string;
    g: GuardrailsConfig;
    key: string;
    credentialBaseUrl: string | null;
    want: Record<string, unknown>;
  }[] = [
    {
      name: "a compatible endpoint with no credential runs on no key",
      g: keyless(),
      key: "",
      credentialBaseUrl: null,
      want: { runnable: true, apiKey: "", baseURL: LOCAL, model: "gr-judge" },
    },
    {
      name: "a configured credential that did not resolve is a missing key",
      g: keyless({ credentialRef: "vault:9" }),
      key: "",
      credentialBaseUrl: null,
      want: { runnable: false, reason: "credential_not_found" },
    },
    {
      name: "a keyed vendor with no key is a missing key",
      g: cfg({ provider: "openai", credentialRef: null }),
      key: "",
      credentialBaseUrl: null,
      want: { runnable: false, reason: "credential_not_found" },
    },
    {
      name: "a compatible endpoint that is not an http(s) URL runs nothing",
      g: keyless({ baseURL: "llama:8080" }),
      key: "",
      credentialBaseUrl: null,
      want: { runnable: false, reason: "endpoint_unusable" },
    },
    {
      name: "a compatible model with no endpoint at all runs nothing",
      g: keyless({ baseURL: null }),
      key: "",
      credentialBaseUrl: null,
      want: { runnable: false, reason: "endpoint_unusable" },
    },
    {
      name: "a keyed compatible model with no endpoint is missing the endpoint",
      g: keyless({ credentialRef: "vault:3", baseURL: null }),
      key: "sk-x",
      credentialBaseUrl: null,
      want: { runnable: false, reason: "endpoint_unusable" },
    },
    {
      name: "the credential's endpoint outranks the typed one",
      g: keyless({ credentialRef: "vault:3" }),
      key: "sk-b",
      credentialBaseUrl: "http://127.0.0.1:18871/v1",
      want: {
        runnable: true,
        apiKey: "sk-b",
        baseURL: "http://127.0.0.1:18871/v1",
      },
    },
  ];
  for (const r of rows)
    test(r.name, () => {
      expect(
        resolveGuardrailsChatModel(r.g, r.key, r.credentialBaseUrl),
      ).toMatchObject(r.want);
    });
});

describe("the screening gate on a keyless endpoint", () => {
  const flow = {
    tenantId: 1n,
    turnId: "keyless-gate",
    source: "playground" as const,
    base: {} as never,
  };
  function recording() {
    const built: Record<string, unknown>[] = [];
    return {
      built,
      make: ((opts: Record<string, unknown>) => {
        built.push(opts);
        return guardrailModel(async () => ({
          content: JSON.stringify({
            violated: false,
            categories: [],
            rationale: "",
          }),
        })) as BaseChatModel;
      }) as never,
    };
  }

  test("builds the model with no key, at the typed endpoint, and judges", async () => {
    const f = recording();
    const seen: GuardrailReport[] = [];
    const gate = buildGuardrailGate({
      langfuseCfg: null,
      cfg: keyless(),
      apiKey: "",
      announce: (r) => {
        seen.push(r);
      },
      flow,
      makeModel: f.make,
    });
    const d = await gate("output", "olá");
    expect([
      d.kind,
      f.built.map((b) => [b.provider, b.baseURL, b.apiKey]),
      seen.some((r) => r.outcome === "unavailable"),
    ]).toEqual(["clean", [["openai-compatible", LOCAL, ""]], false]);
  });

  test("a configured credential that did not resolve builds nothing and says credential_not_found", async () => {
    const f = recording();
    const seen: GuardrailReport[] = [];
    const gate = buildGuardrailGate({
      langfuseCfg: null,
      cfg: keyless({ credentialRef: "vault:404" }),
      apiKey: "",
      announce: (r) => {
        seen.push(r);
      },
      flow,
      makeModel: f.make,
    });
    await gate("output", "olá");
    expect([f.built.length, seen.map((r) => r.cause)]).toEqual([
      0,
      ["credential_not_found"],
    ]);
  });

  test("an endpoint that is not an http(s) URL builds nothing, and is not called a missing key", async () => {
    const f = recording();
    const seen: GuardrailReport[] = [];
    const gate = buildGuardrailGate({
      langfuseCfg: null,
      cfg: keyless({ baseURL: "llama:8080" }),
      apiKey: "",
      announce: (r) => {
        seen.push(r);
      },
      flow,
      makeModel: f.make,
    });
    const d = await gate("output", "olá");
    expect([d.kind, f.built.length, seen.map((r) => r.cause)]).toEqual([
      "unavailable",
      0,
      ["model_unavailable"],
    ]);
  });
});

describe("the write boundary takes the guardrails base URL as given, when it is http(s)", () => {
  const schema = BEHAVIOR_PATCH_SHAPE.guardrails;
  const issuesAt = (baseURL: unknown) => {
    const r = schema.safeParse({ baseURL });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  test("http(s) and null pass, anything else is refused by name", () => {
    expect([
      issuesAt(LOCAL),
      issuesAt("https://gw.internal/tenant-a/v1"),
      issuesAt(null),
      issuesAt("llama:8080"),
      issuesAt("ftp://modelo.local/v1"),
      issuesAt("javascript:alert(1)"),
    ]).toEqual([[], [], [], ["baseURL"], ["baseURL"], ["baseURL"]]);
  });
  test("nothing rewrites the URL on the way in", () => {
    const r = schema.safeParse({ baseURL: "https://gw.internal/tenant-a/v1/" });
    expect(r.success && (r.data as { baseURL?: string }).baseURL).toBe(
      "https://gw.internal/tenant-a/v1/",
    );
  });
});

describe("the configuration health reads the same rule", () => {
  const base = {
    agentEnabled: true,
    modelProvider: "openai",
    modelCredentialRef: "vault:1",
    modelConfig: { provider: "openai", model: "gpt-4o-mini" },
    savedModelProvider: "openai",
    sttEnabled: false,
    sttCredentialRef: "",
    ttsMode: "never",
    ttsCredentialRef: "",
    visionEnabled: false,
    visionCredentialRef: "",
    knownRefs: new Set(["vault:1", "vault:3"]),
  };
  const keysOf = (g: GuardrailsConfig, parent: string | null = null) =>
    computeConfigIssues({
      ...base,
      ...guardrailsHealthInput(g, { parent }),
    }).map((i) => i.key);

  test("keyless with an http(s) endpoint raises nothing", () => {
    expect(keysOf(keyless())).toEqual([]);
  });
  test("keyless with an endpoint that is not http(s) says so, not that a key is missing", () => {
    expect(keysOf(keyless({ baseURL: "llama:8080" }))).toEqual([
      "guardrailsBadEndpoint",
    ]);
  });
  test("a keyed compatible model with no endpoint is missing the endpoint", () => {
    expect([
      keysOf(keyless({ credentialRef: "vault:3", baseURL: null })),
      keysOf(
        keyless({ credentialRef: "vault:3", baseURL: null }),
        "http://127.0.0.1:18871/v1",
      ),
    ]).toEqual([["guardrailsNoEndpoint"], []]);
  });
  test("a configured credential that is gone is still a missing key", () => {
    expect(keysOf(keyless({ credentialRef: "vault:404" }))).toEqual([
      "guardrails",
    ]);
  });
  test("under Decisions, a keyless turn reviewer raises nothing and a bad endpoint is named", () => {
    const decisions = (over: Partial<GuardrailsConfig> = {}) =>
      keyless({
        classifier: "decisions",
        decisions: {
          ...GUARDRAILS_DEFAULTS.decisions,
          credentialRef: "vault:1",
        },
        turnReview: {
          ...GUARDRAILS_DEFAULTS.turnReview,
          enabled: true,
          judge: true,
        },
        ...over,
      });
    expect([keysOf(decisions()), keysOf(decisions({ baseURL: null }))]).toEqual(
      [[], ["guardrailsNoEndpoint"]],
    );
  });
});

describe("the playground's Run guardrails reads the same rule", () => {
  const usable = (g: GuardrailsConfig, credBase: string | null = null) =>
    playgroundGuardrailsUsable(g, { guardrails: credBase, grounding: null });
  test("keyless with an endpoint is usable, without one it is not", () => {
    expect([
      usable(keyless()),
      usable(keyless({ baseURL: "llama:8080" })),
      usable(keyless({ baseURL: null })),
    ]).toEqual([true, false, false]);
  });
  test("a keyed compatible model is usable only with an endpoint to dial", () => {
    const keyed = keyless({ credentialRef: "vault:3", baseURL: null });
    expect([usable(keyed), usable(keyed, "http://127.0.0.1:18871/v1")]).toEqual(
      [false, true],
    );
  });
  test("a keyless turn reviewer under Decisions makes it usable", () => {
    const g = keyless({
      classifier: "decisions",
      output: { ...GUARDRAILS_DEFAULTS.output, enabled: false },
      turnReview: {
        ...GUARDRAILS_DEFAULTS.turnReview,
        enabled: true,
        judge: true,
      },
    });
    expect(usable(g)).toBe(true);
  });
});
