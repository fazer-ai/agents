import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import type { ResolvedModelConfig } from "@/graph/models";
import {
  buildModelAndGraph,
  buildSpeechNormalizer,
  loadAgentConfig,
} from "@/graph/prepare";
import { runScopedOn } from "@/lib/tenancy";
import { TTS_DEFAULTS } from "@/modules/tts/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { encryptedUnderAnotherKey } from "@/tests/utils/foreign-key-blob";
import { codeOnly } from "@/tests/utils/source-text";
import { makeConfig } from "../utils/agent-config";
import { seedChatwootInstance } from "../utils/chatwoot";

describe("buildModelAndGraph — effective baseURL resolution", () => {
  function captureModel() {
    let captured: ResolvedModelConfig | null = null;
    const makeModel = (cfg: ResolvedModelConfig): BaseChatModel => {
      captured = cfg;
      // Minimal stub: graph building only needs the model object to exist.
      return { bindTools: () => ({}) } as unknown as BaseChatModel;
    };
    return { makeModel, getCaptured: () => captured };
  }

  test("credential entry.baseUrl overrides mc.baseURL when present", async () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: {
        provider: "openai-compatible",
        model: "llama-3.1",
        baseURL: "https://fallback.example.com/v1",
      },
      credentialBaseUrl: "https://credential.example.com/v1",
    });
    await buildModelAndGraph(cfg, [], {
      makeModel,
      checkpointer: new MemorySaver(),
    });
    expect(getCaptured()?.baseURL).toBe("https://credential.example.com/v1");
  });

  test("mc.baseURL is used when credentialBaseUrl is null", async () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: {
        provider: "openai-compatible",
        model: "llama-3.1",
        baseURL: "https://fallback.example.com/v1",
      },
      credentialBaseUrl: null,
    });
    await buildModelAndGraph(cfg, [], {
      makeModel,
      checkpointer: new MemorySaver(),
    });
    expect(getCaptured()?.baseURL).toBe("https://fallback.example.com/v1");
  });

  test("both null/undefined → undefined baseURL passed to factory", async () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-4o-mini" },
      credentialBaseUrl: null,
    });
    await buildModelAndGraph(cfg, [], {
      makeModel,
      checkpointer: new MemorySaver(),
    });
    const captured = getCaptured();
    expect(captured).toMatchObject({
      provider: "openai",
      model: "gpt-4o-mini",
    });
    expect(captured).toHaveProperty("baseURL", undefined);
  });
});

describe("buildSpeechNormalizer", () => {
  function captureModel() {
    let captured: ResolvedModelConfig | null = null;
    const makeModel = (cfg: ResolvedModelConfig): BaseChatModel => {
      captured = cfg;
      return {
        invoke: async () => ({ content: "" }),
      } as unknown as BaseChatModel;
    };
    return { makeModel, getCaptured: () => captured as ResolvedModelConfig };
  }

  test("returns undefined when the agent turned the rewrite off", () => {
    const { makeModel } = captureModel();
    const cfg = makeConfig({
      ttsConfig: { ...TTS_DEFAULTS, normalize: false },
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeUndefined();
  });

  test("inherits the agent's model, key and baseURL when nothing of its own is set", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-5", temperature: 0.7 },
      credentialBaseUrl: "https://credential.example.com/v1",
      ttsConfig: { ...TTS_DEFAULTS, normalize: true },
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeDefined();
    expect(getCaptured().provider).toBe("openai");
    expect(getCaptured().model).toBe("gpt-5");
    expect(getCaptured().apiKey).toBe("test-key");
    expect(getCaptured().baseURL).toBe("https://credential.example.com/v1");
  });

  // A rewrite of an answer that already exists: deterministic, and not something to spend reasoning
  // tokens (or the customer's waiting time) on, whatever the operator picked for the agent itself.
  test("pins temperature to 0 and drops the agent's reasoning effort", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: {
        provider: "openai",
        model: "gpt-5",
        temperature: 0.9,
        reasoningEffort: "high",
      },
      ttsConfig: { ...TTS_DEFAULTS, normalize: true },
    });
    buildSpeechNormalizer(cfg, { makeModel });
    expect(getCaptured().temperature).toBe(0);
    expect(getCaptured().reasoningEffort).toBeUndefined();
  });

  // Nothing of the agent's config reaches the factory except what the resolver handed back by name.
  // Pinned as the exact key set, so a field the schema grows later (and a spread would carry across
  // a provider switch) shows up here as an extra key rather than as a silent inheritance.
  test("the factory sees the resolution and nothing else of the agent's config", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: {
        provider: "openai",
        model: "gpt-5",
        credentialRef: "vault:1",
        temperature: 0.9,
        reasoningEffort: "high",
      },
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "google",
        normalizeModel: "gemini-2.5-flash",
        normalizeCredentialRef: "vault:9",
      },
      ttsNormalizeApiKey: "normalizer-key",
    });
    buildSpeechNormalizer(cfg, { makeModel });
    expect(Object.keys(getCaptured()).sort()).toEqual([
      "apiKey",
      "baseURL",
      "model",
      "provider",
      "temperature",
    ]);
  });

  test("its own credential swaps the key, not just the model name", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-5" },
      credentialBaseUrl: "https://agent.example.com/v1",
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "google",
        normalizeModel: "gemini-2.5-flash",
        normalizeCredentialRef: "vault:9",
      },
      ttsNormalizeApiKey: "normalizer-key",
    });
    buildSpeechNormalizer(cfg, { makeModel });
    expect(getCaptured().provider).toBe("google");
    expect(getCaptured().model).toBe("gemini-2.5-flash");
    expect(getCaptured().apiKey).toBe("normalizer-key");
    // Not the agent's gateway, and not a Google one either: Google's adapter has no endpoint to
    // give, so the only correct value here is nothing.
    expect(getCaptured().baseURL).toBeUndefined();
  });

  // Where an endpoint IS honored, it has to be the rewrite's own and not the agent's. Same
  // assertion as above, on the provider that can actually carry it.
  test("its own endpoint reaches the factory on a provider that sends one", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-5" },
      credentialBaseUrl: "https://agent.example.com/v1",
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "openrouter",
        normalizeModel: "openai/gpt-4o-mini",
        normalizeCredentialRef: "vault:9",
      },
      ttsNormalizeApiKey: "normalizer-key",
      ttsNormalizeCredentialBaseUrl: "https://normalizer.example.com/v1",
    });
    buildSpeechNormalizer(cfg, { makeModel });
    expect(getCaptured().apiKey).toBe("normalizer-key");
    expect(getCaptured().baseURL).toBe("https://normalizer.example.com/v1");
  });

  // The runtime wraps the ENTIRE TTS branch in one try/catch, so anything thrown while building the
  // normalizer costs the customer the voice note, not just the rewrite. createChatModel rejects some
  // configurations synchronously (openai-compatible with no base URL), and this config is separately
  // editable, so that throw is reachable with the agent's own model perfectly fine.
  test("a model factory that throws skips the rewrite instead of propagating", () => {
    const cfg = makeConfig({
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "openai-compatible",
      },
    });
    const makeModel = () => {
      throw new Error("openai-compatible provider requires baseURL");
    };
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeUndefined();
  });

  // A local llama.cpp-style endpoint authenticates by its URL and has no key at all. The resolution
  // says `credential: "none"`, and what that has to mean on the wire is an EMPTY key: falling back
  // to `cfg.apiKey` here would ship the agent's OpenAI secret to that endpoint, which is the exact
  // leak the whole provider rule exists to prevent.
  test("a keyless openai-compatible endpoint sends NO key, not the agent's", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-5" },
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "openai-compatible",
        normalizeBaseURL: "http://llama:8080/v1",
      },
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeDefined();
    expect(getCaptured().apiKey).toBe("");
    expect(getCaptured().baseURL).toBe("http://llama:8080/v1");
  });

  // A provider name REST or MCP stored that we do not support. Falling back to the agent's provider
  // while keeping the dedicated credential would hand that key to a vendor it does not belong to.
  test("an unsupported provider name does not run, and no key travels", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "anthropik",
        normalizeCredentialRef: "vault:9",
      },
      ttsNormalizeApiKey: "sk-ant-real-key",
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeUndefined();
    expect(getCaptured()).toBeNull();
  });

  // NOTE: The rewrite's own credential is gone. Reaching for the AGENT's key would be a silent
  // substitution onto a provider that may not accept it, so the rewrite is skipped and the audio
  // goes out from the raw text. The provider is named on purpose: a dedicated credential without one
  // is refused by the resolution itself, which would pass without the vault lookup mattering.
  test("skips entirely when its own credential did not resolve", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "openai",
        normalizeCredentialRef: "vault:404",
      },
      ttsNormalizeApiKey: "",
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeUndefined();
    expect(getCaptured()).toBeNull();
  });

  // What the rule buys, at the layer where it is spent: the key that travels and the host it travels
  // to. The agent runs behind a gateway; the rewrite has a key of its own on the same vendor. The
  // gateway is NOT inherited, because the day the operator repoints the agent (a different tab, its
  // own save) that inheritance would carry this key along with it.
  test("a dedicated key is not sent to the agent's gateway", () => {
    const { makeModel, getCaptured } = captureModel();
    const cfg = makeConfig({
      mc: { provider: "openai", model: "gpt-5" },
      credentialBaseUrl: "https://gateway.example.com/v1",
      ttsConfig: {
        ...TTS_DEFAULTS,
        normalize: true,
        normalizeProvider: "openai",
        normalizeCredentialRef: "vault:9",
      },
      ttsNormalizeApiKey: "sk-rewriter",
    });
    expect(buildSpeechNormalizer(cfg, { makeModel })).toBeDefined();
    expect(getCaptured().apiKey).toBe("sk-rewriter");
    expect(getCaptured().baseURL).toBeUndefined();
  });
});

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;
let obsTenantId = 0n;
let obsInstanceId = 0n;
let obsAgentId = 0n;

beforeAll(async () => {
  if (!dbUp) return;
  obsTenantId = (
    await suDb.tenant.create({
      data: { name: "Obs", slug: `prepare-obs-${process.pid}` },
    })
  ).id;
  obsInstanceId = (
    await seedChatwootInstance(suDb, {
      tenantId: obsTenantId,
      accountId: 1,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    })
  ).id;
  const keyId = (
    await suDb.vaultEntry.create({
      data: {
        tenantId: obsTenantId,
        name: "llm-key",
        secret: encryptJson("sk-test"),
      },
      select: { id: true },
    })
  ).id;
  obsAgentId = (
    await suDb.agent.create({
      data: {
        tenantId: obsTenantId,
        name: "Obs",
        systemPrompt: "p",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${keyId}`,
        },
      },
    })
  ).id;
});

afterAll(async () => {
  if (dbUp && obsTenantId) {
    await suDb.tenant.delete({ where: { id: obsTenantId } });
  }
  await app?.$disconnect();
  await su?.$disconnect();
});

// The observability block is the ONE block the playground's draft overrides do not reach. Every
// other override changes how the agent BEHAVES (prompt, model, tools, guardrails), and the
// playground exists to try those unsaved. This one changes what the platform STORES about the run:
// a draft that widened it would record the customer's tool values, or full-size rows, from a switch
// the operator never committed, while the console's warning reads the saved settings and says
// "Save to apply".
describe("prepare — a draft cannot widen what is recorded", () => {
  // Both directions, so neither "always off" nor "always the draft" passes: the saved switch is on
  // while the draft turns it off, and the other way round.
  test.skipIf(!dbUp)(
    "the draft's observability block is ignored, the saved one decides",
    async () => {
      const recorded = async (saved: boolean, draft: boolean) => {
        await suDb.agent.update({
          where: { id: obsAgentId },
          data: { settings: { observability: { logToolValues: saved } } },
        });
        const cfg = await runScopedOn(
          appDb,
          { tenantId: obsTenantId, userId: null, role: "TENANT_ADMIN" },
          (db) =>
            loadAgentConfig(
              db,
              {
                tenantId: obsTenantId,
                instanceId: obsInstanceId,
                conversationId: 1,
                agentId: obsAgentId,
                threadId: `${obsTenantId}:${obsInstanceId}:1`,
              },
              {
                ignoreDisabled: true,
                overrides: {
                  settings: { observability: { logToolValues: draft } },
                },
              },
            ),
        );
        return cfg?.logToolValues;
      };
      expect({
        savedOffDraftOn: await recorded(false, true),
        savedOnDraftOff: await recorded(true, false),
      }).toEqual({ savedOffDraftOn: false, savedOnDraftOff: true });
    },
  );

  // NOTE: Nowhere else reads it its own way. A second reader on the DRAFT bag (a playground
  // follow-up, say) records the customer's tool values from an unsaved switch while the console says
  // "Save to apply", so proving one call site is not proving the rule.
  test("every reader of the block is one of the four that may have one", async () => {
    const files = new Bun.Glob("src/**/*.{ts,tsx}");
    const found: string[] = [];
    for await (const f of files.scan(
      new URL("../../", import.meta.url).pathname,
    )) {
      if (f.endsWith("modules/flowlog/settings.ts")) continue; // the definition
      // Through the scan, so a comment naming the reader is not counted as a call to it.
      const src = codeOnly(
        await Bun.file(new URL(`../../${f}`, import.meta.url)).text(),
      );
      if (src.includes("readObservabilityConfig(")) found.push(f);
    }
    // NOTE: The turn's own read, the settings DTO, the shared derivation, and the console's form
    // pair. A fifth entry is a fifth answer to the same question.
    expect(found.sort()).toEqual([
      "src/client/pages/agents/observabilityFormState.ts",
      "src/graph/prepare.ts",
      "src/modules/agents/behavior-settings.ts",
      "src/modules/flowlog/debug-mode.ts",
    ]);
  });
});

// A key rotation that re-entered the credentials in use and skipped one a secondary model names: the
// entry stays in the vault, filled, and the current ENCRYPTION_KEY cannot open it. Only the model
// that names it is refused; the turns that never call it load as before.
describe("prepare — a credential the current key cannot decrypt", () => {
  const scoped = { userId: null, role: "TENANT_ADMIN" } as const;
  const load = (agentId: bigint) =>
    runScopedOn(appDb, { tenantId: obsTenantId, ...scoped }, (db) =>
      loadAgentConfig(
        db,
        {
          tenantId: obsTenantId,
          instanceId: obsInstanceId,
          conversationId: 1,
          agentId,
          threadId: `${obsTenantId}:${obsInstanceId}:1`,
        },
        { ignoreDisabled: true },
      ),
    );
  const staleRef = async () =>
    `vault:${
      (
        await suDb.vaultEntry.create({
          data: {
            tenantId: obsTenantId,
            name: `stale-${crypto.randomUUID()}`,
            kind: "openai",
            secret: encryptedUnderAnotherKey("sk-before-rotation"),
          },
          select: { id: true },
        })
      ).id
    }`;
  const agentWith = async (
    modelConfig: Record<string, string>,
    settings: Record<string, unknown>,
  ) =>
    (
      await suDb.agent.create({
        data: {
          tenantId: obsTenantId,
          name: `Stale ${crypto.randomUUID()}`,
          systemPrompt: "p",
          modelConfig,
          settings: settings as object,
        },
      })
    ).id;

  test.skipIf(!dbUp)(
    "a secondary model's undecryptable key leaves that model off and the turn loads",
    async () => {
      const mainKey = (
        await suDb.agent.findUniqueOrThrow({
          where: { id: obsAgentId },
          select: { modelConfig: true },
        })
      ).modelConfig as Record<string, string>;
      const stale = await staleRef();
      const override = {
        provider: "openai",
        model: "gpt-4o-mini",
        credentialRef: stale,
      };
      const agentId = await agentWith(mainKey, {
        followUpModel: override,
        choiceCheck: override,
        memory: { compaction: { enabled: true, ...override } },
      });
      const cfg = await load(agentId);
      expect(cfg).not.toBeNull();
      expect({
        apiKey: cfg?.apiKey,
        followUpModelApiKey: cfg?.followUpModelApiKey,
        choiceCheckApiKey: cfg?.choiceCheckApiKey,
        memoryCompactionApiKey: cfg?.memoryCompactionApiKey,
      }).toEqual({
        apiKey: "sk-test",
        followUpModelApiKey: "",
        choiceCheckApiKey: "",
        memoryCompactionApiKey: "",
      });
    },
  );

  test.skipIf(!dbUp)(
    "the agent's own undecryptable key refuses the turn without throwing",
    async () => {
      const agentId = await agentWith(
        {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: await staleRef(),
        },
        {},
      );
      expect(await load(agentId)).toBeNull();
    },
  );

  const staleEntry = async (kind: string, value: unknown) =>
    `vault:${
      (
        await suDb.vaultEntry.create({
          data: {
            tenantId: obsTenantId,
            name: `stale-${crypto.randomUUID()}`,
            kind,
            secret: encryptedUnderAnotherKey(value),
          },
          select: { id: true },
        })
      ).id
    }`;
  const mainModel = async () =>
    (
      await suDb.agent.findUniqueOrThrow({
        where: { id: obsAgentId },
        select: { modelConfig: true },
      })
    ).modelConfig as Record<string, string>;

  test.skipIf(!dbUp)(
    "an undecryptable Langfuse credential leaves tracing off and the turn loads",
    async () => {
      const ref = await staleEntry("langfuse", {
        publicKey: "pk-lf",
        secretKey: "sk-lf",
      });
      await suDb.tenant.update({
        where: { id: obsTenantId },
        data: { settings: { langfuse: { enabled: true, credentialRef: ref } } },
      });
      const warn = spyOn(logger, "warn");
      try {
        const cfg = await load(await agentWith(await mainModel(), {}));
        expect(cfg).not.toBeNull();
        expect(cfg?.langfuseCfg).toBeNull();
        expect(
          warn.mock.calls.some(
            (c) =>
              String(c[0]).startsWith("langfuse:") && c.slice(1).includes(ref),
          ),
        ).toBe(true);
      } finally {
        warn.mockRestore();
        await suDb.tenant.update({
          where: { id: obsTenantId },
          data: { settings: {} },
        });
      }
    },
  );

  test.skipIf(!dbUp)(
    "an undecryptable MCP credential keeps the connection's selection, marked unavailable",
    async () => {
      const agentId = await agentWith(await mainModel(), {});
      const conn = await suDb.mcpServerConnection.create({
        data: {
          tenantId: obsTenantId,
          name: `crm-${crypto.randomUUID().slice(0, 8)}`,
          transport: "streamableHttp",
          url: "https://mcp.example.com/mcp",
          credentialRef: await staleEntry(
            "bearer_token",
            "tok-before-rotation",
          ),
        },
      });
      await suDb.agentToolSelection.create({
        data: {
          tenantId: obsTenantId,
          agentId,
          source: "MCP",
          mcpServerConnectionId: conn.id,
          knowledgeBaseIds: [],
          enabledTools: ["lookup_order"],
        },
      });
      const warn = spyOn(logger, "warn");
      const cfg = await load(agentId);
      const calls = [...warn.mock.calls];
      warn.mockRestore();
      expect(
        calls.some(
          (c) =>
            String(c[0]).startsWith("mcp:") &&
            c.slice(1).includes(conn.credentialRef),
        ),
      ).toBe(true);
      expect(cfg).not.toBeNull();
      expect(
        cfg?.mcpSelections.map((s) => ({
          connId: s.connId,
          secret: s.secret,
          credentialUnreadable: s.credentialUnreadable,
          enabledTools: s.enabledTools,
        })),
      ).toEqual([
        {
          connId: conn.id,
          secret: null,
          credentialUnreadable: true,
          enabledTools: ["lookup_order"],
        },
      ]);
    },
  );

  test.skipIf(!dbUp)(
    "a grant with no tool picked reads no credential and logs nothing",
    async () => {
      const agentId = await agentWith(await mainModel(), {});
      const conn = await suDb.mcpServerConnection.create({
        data: {
          tenantId: obsTenantId,
          name: `crm-${crypto.randomUUID().slice(0, 8)}`,
          transport: "streamableHttp",
          url: "https://mcp.example.com/mcp",
          credentialRef: await staleEntry(
            "bearer_token",
            "tok-before-rotation",
          ),
        },
      });
      await suDb.agentToolSelection.create({
        data: {
          tenantId: obsTenantId,
          agentId,
          source: "MCP",
          mcpServerConnectionId: conn.id,
          knowledgeBaseIds: [],
          enabledTools: [],
        },
      });
      const warn = spyOn(logger, "warn");
      const cfg = await load(agentId);
      const calls = [...warn.mock.calls];
      warn.mockRestore();
      expect(calls.filter((c) => String(c[0]).startsWith("mcp:"))).toEqual([]);
      expect(cfg?.mcpSelections).toEqual([]);
    },
  );
});
