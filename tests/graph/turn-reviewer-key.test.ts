import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { loadAgentConfig } from "@/graph/prepare";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The turn reviewer runs on the guardrails chat model under the screening gate's rule
// (`resolveGuardrailsChatModel`): a configured credential that did not resolve is no model and the
// review writes `credential_not_found`; an OpenAI-compatible endpoint with no credential runs keyless.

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
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
let instanceId = 0n;
let keyId = 0n;
const CONV_ID = 15791;

function ctx(t: bigint): TenantContext {
  return { tenantId: t, userId: null, role: "TENANT_ADMIN" };
}

const load = (agentId: bigint) =>
  runScopedOn(appDb, ctx(tenantId), (db) =>
    loadAgentConfig(db, {
      tenantId,
      instanceId,
      conversationId: CONV_ID,
      agentId,
      threadId: `${tenantId}:${instanceId}:${CONV_ID}`,
    }),
  );

const agentWith = async (name: string, guardrails: object) =>
  (
    await suDb.agent.create({
      data: {
        tenantId,
        name,
        systemPrompt: "Você é um assistente.",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${keyId}`,
        },
        settings: {
          guardrails: {
            enabled: true,
            turnReview: { enabled: true, judge: true },
            ...guardrails,
          },
        },
      },
    })
  ).id;

describe.skipIf(!dbUp)("the turn reviewer's key at turn prep", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "Revisor", slug: `revisor-chave-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 1,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      })
    ).id;
    keyId = (
      await suDb.vaultEntry.create({
        data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    if (dbUp && tenantId) await suDb.tenant.delete({ where: { id: tenantId } });
    await app?.$disconnect();
    await su?.$disconnect();
  });

  // The bug it catches: a keyless OpenAI-compatible chat model refused as `credential_not_found`
  // while the screening gate and every other keyless reader run it, and a configured credential
  // that is gone read as keyless.
  test("a compatible endpoint with no credential reviews keyless, and a gone credential is a missing key", async () => {
    const compatible = {
      provider: "openai-compatible",
      model: "modelo-local",
      baseURL: "http://modelo.local/v1",
    };
    const keyless = await agentWith("Sem chave", compatible);
    const gone = await agentWith("Chave apagada", {
      ...compatible,
      credentialRef: "vault:999999999",
    });
    const undialable = await agentWith("URL inválida", {
      ...compatible,
      baseURL: "llama:8080",
    });
    const keyed = await agentWith("Com chave", {
      provider: "openai",
      model: "gpt-4o-mini",
      credentialRef: `vault:${keyId}`,
    });
    const withEndpoint = (
      await suDb.vaultEntry.create({
        data: {
          tenantId,
          name: "gateway-key",
          secret: encryptJson("sk-gateway"),
          baseUrl: "http://gateway.local/v1",
        },
        select: { id: true },
      })
    ).id;
    const credentialHost = await agentWith("Endpoint da credencial", {
      ...compatible,
      credentialRef: `vault:${withEndpoint}`,
    });
    expect([
      (await load(keyless))?.turnReviewer,
      (await load(gone))?.turnReviewer,
      (await load(undialable))?.turnReviewer,
      (await load(keyed))?.turnReviewer,
      (await load(credentialHost))?.turnReviewer,
    ]).toMatchObject([
      { runnable: true, apiKey: "", baseURL: "http://modelo.local/v1" },
      { runnable: false, reason: "credential_not_found" },
      { runnable: false, reason: "endpoint_unusable" },
      { runnable: true, apiKey: "sk-test" },
      {
        runnable: true,
        apiKey: "sk-gateway",
        baseURL: "http://gateway.local/v1",
      },
    ]);
  });

  // The bug it catches: rules alone, with the model reviewer off, still resolving its key on every
  // turn and reporting a missing credential for a model nothing calls.
  test("with the model reviewer off there is no reviewer, key or not", async () => {
    const rulesOnly = await agentWith("Só regras", {
      provider: "openai",
      model: "gpt-4o-mini",
      credentialRef: `vault:${keyId}`,
      turnReview: {
        enabled: true,
        judge: false,
        rules: [{ name: "r", pattern: "x", note: "n" }],
      },
    });
    const loaded = await load(rulesOnly);
    expect(loaded?.turnReviewer ?? null).toBeNull();
    expect(loaded?.guardrails.turnReview.rules).toHaveLength(1);
  });

  // The bug it catches: the screening's key read and decrypted on every turn of an agent whose
  // only check is the rules, so a stale entry warned about a model nothing calls.
  test("the screening key is resolved only when a check runs on a model", async () => {
    const rules = {
      enabled: true,
      judge: false,
      rules: [{ name: "r", pattern: "x", note: "n" }],
    };
    const keyed = { provider: "openai", model: "gpt-4o-mini" };
    const rulesOnly = await agentWith("Regras, sem triagem", {
      ...keyed,
      credentialRef: `vault:${keyId}`,
      input: { enabled: false },
      output: { enabled: false },
      turnReview: rules,
    });
    const screening = await agentWith("Regras e triagem", {
      ...keyed,
      credentialRef: `vault:${keyId}`,
      input: { enabled: false },
      output: { enabled: true },
      turnReview: rules,
    });
    expect([
      (await load(rulesOnly))?.guardrailsApiKey,
      (await load(screening))?.guardrailsApiKey,
    ]).toEqual(["", "sk-test"]);
    // Under Decisions the classifier's key is the screening's alone: with only the model
    // reviewer on, it is not read, and the reviewer still gets the chat key.
    const reviewerOnly = await agentWith("Decisions, só revisor", {
      ...keyed,
      credentialRef: `vault:${keyId}`,
      classifier: "decisions",
      decisions: { provider: "openai", credentialRef: `vault:${keyId}` },
      input: { enabled: false },
      output: { enabled: false },
      turnReview: { enabled: true, judge: true },
    });
    const loaded = await load(reviewerOnly);
    expect([loaded?.guardrailsApiKey, loaded?.turnReviewer]).toMatchObject([
      "",
      { runnable: true, apiKey: "sk-test" },
    ]);
  });

  // The bug it catches: the grounding switched on with no source builds no gate, and its key was
  // still read and decrypted on every turn.
  test("the grounding's key is resolved only when it has a source to check against", async () => {
    const grounding = (sourceTools: string[]) => ({
      provider: "openai",
      model: "gpt-4o-mini",
      input: { enabled: false },
      output: { enabled: false },
      turnReview: { enabled: false },
      factualGrounding: {
        enabled: true,
        provider: "openai",
        model: "gpt-4o-mini",
        credentialRef: `vault:${keyId}`,
        sourceTools,
      },
    });
    const bare = await load(await agentWith("Sem fonte", grounding([])));
    const sourced = await load(
      await agentWith("Com fonte", grounding(["search_knowledge"])),
    );
    expect(bare?.guardrails.factualGrounding.enabled).toBe(true);
    expect(bare?.groundingReviewer ?? null).toBeNull();
    expect(sourced?.groundingReviewer).toMatchObject({
      runnable: true,
      apiKey: "sk-test",
    });
  });
});
