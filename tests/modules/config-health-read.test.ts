import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { formatVaultRef } from "@/client/lib/credentialRef";
import type { TenantContext } from "@/lib/tenancy";
import {
  configHealthAfterWrite,
  readAgentConfigHealth,
} from "@/modules/agents/config-health-read";
import {
  getAgentToolSelections,
  listKnowledgeBasesNeedingIndex,
} from "@/modules/agents/service";
import {
  AGENT_EXPORT_KIND,
  AGENT_EXPORT_VERSION,
} from "@/modules/agents/transfer";
import { readGoogleApprovalStatus } from "@/modules/integrations/google-mcp/approval";
import { testGoogleConnection } from "@/modules/integrations/google-mcp/connection-test";
import { recordGoogleMcpUsage } from "@/modules/integrations/google-mcp/usage";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentConfigHealth } from "@/modules/mcp/read";
import { buildMcpServer } from "@/modules/mcp/server";
import { agentSettingsSet } from "@/modules/mcp/write";
import {
  agentClone,
  agentCreate,
  agentImport,
  agentToolsSet,
  agentUpdate,
} from "@/modules/mcp/write-agents";
import { dbProbeFailed } from "@/tests/db-gate";
import { encryptedUnderAnotherKey } from "@/tests/utils/foreign-key-blob";
import { fakeGoogleCalendar } from "../utils/fake-google-calendar-mcp";

// The same warnings the console's editor panel computes, asked for by something that is not a
// browser. The state under test is the one an onboarding driven through MCP produces: a credential
// whose secret was never filled (`credential_create` leaves exactly that) and guardrails switched on.
// Both are silent at runtime: the pending credential fails at first use, and the guardrail block is
// skipped, so every message goes out unscreened while the switch reads "on". The seed builds those
// states through the vault the way the product does (a `pending` row, plus a live entry to prove the
// reading tells them apart), then asks the module, the MCP read tool, and a write's own report.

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

let tenantId = 0n;
let otherTenantId = 0n;
let brokenAgent = 0n;
let healthyAgent = 0n;
let degradedAgent = 0n;
let failingAgent = 0n;
let ragAgent = 0n;
let unconfiguredAgent = 0n;
let chatwootAgent = 0n;
let otherAgent = 0n;
let pendingRef = "";
let liveRef = "";

function ctx(t: bigint): TenantContext {
  return { tenantId: t, userId: null, role: "TENANT_ADMIN" };
}

function principal(t: bigint): VerifiedToken {
  return {
    userId: 1n,
    tenantId: t,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  };
}

describe.skipIf(!dbUp)("agent configuration health", () => {
  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "CH", slug: `ch-${process.pid}` },
      })
    ).id;
    otherTenantId = (
      await suDb.tenant.create({
        data: { name: "CHB", slug: `ch-b-${process.pid}` },
      })
    ).id;
    // A reference-only entry: `credential_create` over MCP writes exactly this, and the operator is
    // supposed to fill the secret afterwards; nothing else on the MCP path says it is still pending.
    const pending = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "stt-key",
        kind: "generic",
        secret: encryptJson({}),
        status: "pending",
      },
    });
    pendingRef = formatVaultRef(String(pending.id));
    const live = await suDb.vaultEntry.create({
      data: {
        tenantId,
        name: "model-key",
        kind: "generic",
        secret: encryptJson("sk-live"),
      },
    });
    liveRef = formatVaultRef(String(live.id));

    brokenAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Broken",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          settings: {
            // On, with no key. `prepare.ts` gates the analysis on `enabled && credentialRef`, so the
            // block never runs, nothing is written at runtime, and the agent answers normally.
            guardrails: { enabled: true },
            // Wired to the reference-only entry above.
            stt: { enabled: true, credentialRef: pendingRef },
          },
        },
        select: { id: true },
      })
    ).id;
    healthyAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Healthy",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          // STT ships ON by default (STT_DEFAULTS), so an agent that never configured it is an agent
          // with a credentialled feature and no credential. Switched off here on purpose: this row
          // exists to prove a clean answer is reachable at all.
          settings: { stt: { enabled: false } },
        },
        select: { id: true },
      })
    ).id;
    // Nothing blocking, one feature that is on and cannot run. This row exists for one question the
    // other two cannot answer: whether `healthy` means "answers at all" or "does what it is
    // configured to do". Without it, the broken agent's blocking issue answers for both.
    degradedAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Degraded",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          settings: { stt: { enabled: true, credentialRef: pendingRef } },
        },
        select: { id: true },
      })
    ).id;
    // Guardrails ON and CREDENTIALLED, with analyses that could not run. This is the state the
    // configuration alone cannot see: a retired model id, a parameter the vendor rejects and a
    // chronic timeout are all valid configuration until the call is made, and the pass is fail-open.
    failingAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Failing screen",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          settings: {
            guardrails: { enabled: true, credentialRef: liveRef },
            stt: { enabled: false },
          },
        },
        select: { id: true },
      })
    ).id;
    await suDb.executionLog.createMany({
      data: [
        {
          tenantId,
          turnId: `ch-g1-${process.pid}`,
          agentId: failingAgent,
          stage: "guardrail",
          level: "warn",
          status: "error",
          source: "inbox",
          errorMessage: "401 incorrect api key provided",
          createdAt: new Date(Date.now() - 90 * 60_000),
        },
        {
          tenantId,
          turnId: `ch-g2-${process.pid}`,
          agentId: failingAgent,
          stage: "guardrail",
          level: "warn",
          status: "error",
          source: "inbox",
          errorMessage: "400 temperature is not supported",
          createdAt: new Date(Date.now() - 5 * 60_000),
        },
      ],
    });
    // A knowledge base this agent is granted, holding a document nobody indexed. Two fields of the
    // input come from two different services here (the tenant's embedding credential and the agent's
    // RAG grant), and the answer depends on BOTH: with embedding unusable the reading is supposed to
    // roll every per-base prompt up into the one issue that names the real blocker.
    const kb = await suDb.knowledgeBase.create({
      data: { tenantId, name: "Catálogo" },
      select: { id: true },
    });
    await suDb.knowledgeDocument.create({
      data: {
        tenantId,
        knowledgeBaseId: kb.id,
        title: "tabela.pdf",
        sourceType: "import",
        content: "x",
        status: "UNINDEXED",
      },
    });
    ragAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "RAG",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          settings: { stt: { enabled: false } },
        },
        select: { id: true },
      })
    ).id;
    await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: ragAgent,
        source: "RAG",
        knowledgeBaseIds: [kb.id],
        enabledTools: [],
      },
    });
    // `modelConfig: {}` is storable BY DESIGN (validateModelConfigForWrite: "unconfigured — the agent
    // simply won't run until set"), and an agent created over REST or MCP without one lands exactly
    // there. Nothing else is on, so this row answers one question: does a reading that finds no
    // problems mean the agent works.
    unconfiguredAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Unconfigured",
          systemPrompt: "x",
          modelConfig: {},
          settings: { stt: { enabled: false } },
        },
        select: { id: true },
      })
    ).id;
    // An agent bound to an inbox on a Chatwoot nobody can reach. The reader absorbs that failure per
    // account and answers with a SHORT LIST, which is indistinguishable from "no inbox answers out
    // of hours" — the exact case `unchecked` exists to name.
    const deployment = await suDb.chatwootDeployment.create({
      data: {
        tenantId,
        baseUrl: `http://127.0.0.1:9/p${process.pid}`,
        adminToken: encryptJson("nope"),
      },
    });
    const cwInstance = await suDb.chatwootInstance.create({
      data: {
        tenantId,
        deploymentId: deployment.id,
        accountId: 1,
        serverKey: `http://127.0.0.1:9/p${process.pid}`,
        accountName: "unreachable",
      },
    });
    chatwootAgent = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Bound to a dead Chatwoot",
          systemPrompt: "x",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: liveRef,
          },
          settings: { stt: { enabled: false } },
        },
        select: { id: true },
      })
    ).id;
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: cwInstance.id,
        chatwootInboxId: 4242,
        name: "mirror",
        agentId: chatwootAgent,
      },
    });
    otherAgent = (
      await suDb.agent.create({
        data: {
          tenantId: otherTenantId,
          name: "Theirs",
          systemPrompt: "x",
          modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    for (const tid of [tenantId, otherTenantId]) {
      if (!tid) continue;
      for (const table of [
        "execution_logs",
        "inboxes",
        "chatwoot_instances",
        "chatwoot_deployments",
        "audit_logs",
        "agents",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tid}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  describe("readAgentConfigHealth", () => {
    test("guardrails on with no credential is reported, as blocking", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
      });
      const guardrails = health.issues.find((i) => i.key === "guardrails");
      expect(guardrails?.severity).toBe("blocking");
      // The sentence, not just the key: a caller that is not the console has nothing else to read.
      expect(guardrails?.message).toContain("unscreened");
      expect(health.healthy).toBe(false);
      expect(health.counts.blocking).toBeGreaterThanOrEqual(1);
    });

    // `SEVERITY_ORDER` says worst-first and nothing was applying it, which is the shape of dead
    // mechanism this repo does not keep. The broken agent carries one of each severity, so this
    // asserts BOTH halves: severities in declared order, and — inside a severity — the feature order
    // the shared computation produced, which is what a stable sort preserves and a clever one loses.
    test("issues come back worst-first, stable inside each severity", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
      });
      const severities = health.issues.map((i) => i.severity);
      expect(severities).toEqual(
        [...severities].sort(
          (a, b) =>
            ["blocking", "degraded", "advisory"].indexOf(a) -
            ["blocking", "degraded", "advisory"].indexOf(b),
        ),
      );
      // A blocking issue exists and is first; the degraded one (pending STT credential) is not.
      expect(health.issues[0]?.severity).toBe("blocking");
      expect(severities).toContain("degraded");
    });

    test("a credential referenced but never filled is told apart from a missing one", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
      });
      const stt = health.issues.find((i) => i.key === "stt");
      expect(stt?.pending).toBe(true);
      expect(stt?.unresolved).toBeUndefined();
      // The fix is to fill the secret in place, so the caller is handed the entry to fill.
      expect(stt?.vaultId).toBe(pendingRef.replace("vault:", ""));
      expect(stt?.severity).toBe("degraded");
    });

    // The line between the two severities that stop an install, stated where it is decided. A
    // reading that only counted blocking issues would call this agent healthy while every voice note
    // a customer sends goes untranscribed.
    test("a feature that is on and cannot run is enough to be unhealthy", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), degradedAgent, {
        base: appDb,
      });
      expect(health.counts.blocking).toBe(0);
      expect(health.counts.degraded).toBeGreaterThanOrEqual(1);
      expect(health.healthy).toBe(false);
    });

    // Configuration alone cannot answer this one, so it is the check that proves the reading takes
    // the live measurement rather than only walking the settings bag. Suppressed while a credential
    // verdict is live (with no key the runtime writes no failure rows at all), which is why this
    // agent has one.
    test("a credentialled guardrail that could not run is reported, with the count and the cause", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), failingAgent, {
        base: appDb,
      });
      const failing = health.issues.find((i) => i.key === "guardrailsFailing");
      expect(failing?.severity).toBe("blocking");
      expect(failing?.message).toContain("2");
      expect(failing?.message).toContain("400 temperature is not supported");
      expect(health.issues.some((i) => i.key === "guardrails")).toBe(false);
      expect(health.unchecked).toEqual([]);
    });

    // The other half of the same seam: the reading is not taken when the screen is off, so an agent
    // with guardrails disabled carries no count and asks the log nothing.
    test("with guardrails off there is no failure line", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), healthyAgent, {
        base: appDb,
      });
      expect(health.issues.some((i) => i.key === "guardrailsFailing")).toBe(
        false,
      );
    });

    // The tenant has no embedding credential, so the per-base "index me" prompts roll up into the
    // one issue that names what is actually blocking them. Both halves of that answer are wiring
    // this module owns: the grant comes from the agent, the credential from the tenant.
    test("an unindexed base points at the embedding credential, not at itself", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), ragAgent, {
        base: appDb,
      });
      const embedding = health.issues.find((i) => i.key === "embedding");
      expect(embedding).toBeDefined();
      expect(health.issues.some((i) => i.key === "knowledge")).toBe(false);
      expect(health.counts.degraded).toBeGreaterThanOrEqual(1);
      // The tenant has no embedding credential at all, which is a different fix from one that was
      // deleted or never filled — and the three states are three sentences. Asserted because the key
      // alone survives the reading passing any garbage ref through: an unresolvable one raises the
      // same key from the same line.
      expect(embedding?.pending).toBeUndefined();
      expect(embedding?.unresolved).toBeUndefined();
    });

    // NOTE: The line `healthy` draws, tested from the side that makes it dangerous: a reading with nothing
    // to report on an agent that answers nobody. The credential check cannot raise this: it asks whether
    // a CONFIGURED provider has a key, and there is no provider to ask about.
    // The scope the focused query has to keep: the grant is per AGENT and the count is per BASE, so a
    // base with unindexed documents this agent was never granted must not appear. The query filters it,
    // not a tenant-wide list, and that filter is the half a refactor gets wrong.
    test("a knowledge base this agent was not granted stays out", async () => {
      const stranger = await suDb.knowledgeBase.create({
        data: { tenantId, name: "Não concedida" },
        select: { id: true },
      });
      await suDb.knowledgeDocument.create({
        data: {
          tenantId,
          knowledgeBaseId: stranger.id,
          title: "outro.pdf",
          sourceType: "import",
          content: "x",
          status: "UNINDEXED",
        },
      });
      // The focused query the reading takes its bases from: only the granted one, by name. The rollup
      // into one embedding issue would hide a leak from the reading's own answer.
      const needing = await listKnowledgeBasesNeedingIndex(
        ctx(tenantId),
        ragAgent,
        appDb,
      );
      expect(needing.map((b) => b.name)).toEqual(["Catálogo"]);
      expect(needing.map((b) => b.id)).not.toContain(String(stranger.id));
    });

    // AN EXPORT CARRYING TWO RAG GRANTS. The export vocabulary does not forbid it, and the table
    // does: `ats_rag_uq` is a unique index on (agent_id) WHERE source = 'RAG', so an import that
    // appended would die on a constraint the caller never named. Merged, both bases land, and the
    // health read — which reads the single row the index guarantees — sees both.
    test("an import with two RAG grants lands as one, with both bases", async () => {
      const a = await suDb.knowledgeBase.create({
        data: { tenantId, name: `two-a-${process.pid}` },
        select: { id: true },
      });
      const b = await suDb.knowledgeBase.create({
        data: { tenantId, name: `two-b-${process.pid}` },
        select: { id: true },
      });
      const ragGrant = (names: string[]) => ({
        source: "RAG" as const,
        enabledTools: ["search_knowledge"],
        knowledgeBases: names,
      });
      const r = await agentImport(
        principal(tenantId),
        {
          export: {
            version: AGENT_EXPORT_VERSION,
            kind: AGENT_EXPORT_KIND,
            agent: {
              name: `two-rag-${process.pid}`,
              systemPrompt: "x",
              modelConfig: {},
              settings: {},
              transferWithSummary: false,
              businessHours: null,
              followUpHours: null,
              tools: [
                ragGrant([`two-a-${process.pid}`]),
                ragGrant([`two-b-${process.pid}`]),
              ],
              credentials: [],
            },
          },
          dry_run: false,
        },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const importedId = BigInt((r.data.agent as { id: string }).id);
      const rows = await suDb.agentToolSelection.findMany({
        where: { agentId: importedId, source: "RAG" },
        select: { knowledgeBaseIds: true },
      });
      expect(rows).toHaveLength(1);
      expect((rows[0]?.knowledgeBaseIds ?? []).map(String).sort()).toEqual(
        [String(a.id), String(b.id)].sort(),
      );
    });

    test("an agent with no model at all is not healthy", async () => {
      const health = await readAgentConfigHealth(
        ctx(tenantId),
        unconfiguredAgent,
        { base: appDb },
      );
      const unset = health.issues.find((i) => i.key === "modelNotRunnable");
      expect(unset?.severity).toBe("blocking");
      // The sentence a caller acts on, not just the key.
      expect(unset?.message).toContain("Choose a provider, a model");
      expect(health.healthy).toBe(false);
    });

    // A per-account failure is absorbed INSIDE the reader, so the outer catch never sees it and the
    // list comes back short rather than rejected. Without the count travelling out of that reader,
    // this call would report a complete, clean answer about a server it never reached.
    test("a Chatwoot it could not reach lands in unchecked, not in silence", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), chatwootAgent, {
        base: appDb,
      });
      expect(health.unchecked).toContain("chatwootOutOfOffice");
      expect(health.issues.some((i) => i.key.startsWith("outOfHours"))).toBe(
        false,
      );
    });

    // NOTE: The reading runs on EVERY agent write, so what it touches is part of its contract. The
    // editor's `getAgentToolSelections` answers the same question by loading the tenant's whole tool
    // catalog (tool definitions, MCP connections, integration instances, document-template bodies):
    // right for a page that draws all of it, wrong for a write path. Asserted by counting the models the
    // read queries, because a refactor reaching for the convenient helper would put the tenant-wide work
    // back with every other test still green.
    test("it does not load the tenant's whole tool catalog", async () => {
      const touched = new Set<string>();
      const counted = appDb.$extends({
        query: {
          $allModels: {
            $allOperations({ model, args, query }) {
              if (model) touched.add(model);
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      await readAgentConfigHealth(ctx(tenantId), ragAgent, {
        base: counted,
        live: false,
      });
      expect(touched.has("KnowledgeDocument")).toBe(true);
      for (const model of [
        "ToolDefinition",
        "DocumentTemplate",
        "McpServerConnection",
        "IntegrationInstance",
      ]) {
        expect(`${model}: ${touched.has(model)}`).toBe(`${model}: false`);
      }
    });

    test("an agent with nothing wrong comes back healthy and empty", async () => {
      const health = await readAgentConfigHealth(ctx(tenantId), healthyAgent, {
        base: appDb,
      });
      expect(health.issues).toEqual([]);
      expect(health.healthy).toBe(true);
      expect(health.counts).toEqual({ blocking: 0, degraded: 0, advisory: 0 });
    });

    test("the sentence follows the requested language", async () => {
      const en = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
        locale: "en",
      });
      const pt = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
        locale: "pt-BR",
      });
      const of = (h: typeof en) =>
        h.issues.find((i) => i.key === "guardrails")?.message ?? "";
      expect(of(en)).not.toBe("");
      expect(of(pt)).not.toBe("");
      expect(of(pt)).not.toBe(of(en));
    });

    // The half a clean answer cannot state on its own. Both live readings fail as an EMPTY result,
    // which is indistinguishable from "nothing to report", so skipping them has to be visible.
    test("the cheap variant names the checks it did not take", async () => {
      const full = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
      });
      expect(full.unchecked).toEqual([]);
      const cheap = await readAgentConfigHealth(ctx(tenantId), brokenAgent, {
        base: appDb,
        live: false,
      });
      expect(cheap.unchecked).toContain("chatwootOutOfOffice");
      // Guardrails are ON for this agent, so its health reading is one of the skipped ones.
      expect(cheap.unchecked).toContain("guardrailHealth");
    });

    test("another tenant's agent is not readable", async () => {
      await expect(
        readAgentConfigHealth(ctx(tenantId), otherAgent, { base: appDb }),
      ).rejects.toThrow(/not found/i);
    });
  });

  // NOTE: An install done entirely through MCP, with the console never opened.
  describe("agent_config_health (MCP)", () => {
    test("the tool returns the same list the editor would have shown", async () => {
      const r = await agentConfigHealth(
        principal(tenantId),
        { agent_id: String(brokenAgent) },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const health = r.data.health as {
        healthy: boolean;
        issues: { key: string; severity: string; message: string }[];
      };
      expect(health.healthy).toBe(false);
      expect(health.issues.map((i) => i.key)).toContain("guardrails");
      expect(health.issues.every((i) => i.message.length > 0)).toBe(true);
    });

    // NOTE: THE DOCUMENTED SHAPE IS PART OF THE TOOL: a model reads the description and goes looking for
    // the fields it names, and nothing else checks that text against the code. So this compares the TEXT
    // against the answer actually produced, rather than against a second list of field names that would
    // drift the same way.
    test("the tool's own description names the shape it returns", async () => {
      // The description as a client is handed it, from tools/list.
      const server = buildMcpServer(principal(tenantId));
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await server.connect(serverT);
      const client = new Client({ name: "config-health-shape", version: "0" });
      await client.connect(clientT);
      let description = "";
      try {
        description =
          (await client.listTools()).tools.find(
            (t) => t.name === "agent_config_health",
          )?.description ?? "";
      } finally {
        await client.close();
      }
      // A SET COMPARISON against the documented shape line, not "is each field mentioned somewhere":
      // the description names these fields more than once, so a presence check passes with one occurrence
      // wrong.
      const shape = description.match(/Returns `\{ health: \{([^}]*)\}/);
      expect(shape).not.toBeNull();
      const documented = (shape?.[1] ?? "")
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean)
        .sort();
      const r = await agentConfigHealth(
        principal(tenantId),
        { agent_id: String(brokenAgent) },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // NOTE: The `{ health: … }` wrapper itself is part of the documented shape.
      expect(Object.keys(r.data)).toEqual(["health"]);
      expect(description).toContain("{ health:");
      const health = r.data.health as Record<string, unknown>;
      expect(Object.keys(health).sort()).toEqual(documented);
    });

    // OVER A REAL MCP CLIENT, which is the one thing calling the function directly cannot show: that
    // the tool is registered, that its input schema is what a client sees, and that a call reaches
    // the handler. The transport is the SDK's own in-memory pair, the same one the tools/list checks
    // use.
    //
    // Driven with an unparseable id on purpose: the answer comes from `parseMcpId` inside the
    // handler, which proves the whole path without this case needing a database of its own — the
    // behaviour WITH data is what every other case here covers.
    test("a real MCP client can list it and call it", async () => {
      const server = buildMcpServer(principal(tenantId));
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await server.connect(serverT);
      const client = new Client({ name: "config-health", version: "0" });
      await client.connect(clientT);
      try {
        const tool = (await client.listTools()).tools.find(
          (t) => t.name === "agent_config_health",
        );
        expect(tool).toBeDefined();
        const schema = tool?.inputSchema as
          | { properties?: Record<string, unknown> }
          | undefined;
        expect(Object.keys(schema?.properties ?? {})).toContain("agent_id");
        const called = (await client.callTool({
          name: "agent_config_health",
          arguments: { agent_id: "not-a-number" },
        })) as { content: { type: string; text: string }[] };
        expect(called.content[0]?.text ?? "").toContain("invalid agent_id");
      } finally {
        await client.close();
      }
    });

    test("the read gate applies before any of it", async () => {
      const r = await agentConfigHealth(
        { ...principal(tenantId), scopes: [] },
        { agent_id: String(brokenAgent) },
        { base: appDb },
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("insufficient_scope");
    });
  });

  // The earlier half of the same answer: a write that CREATES a known-bad state says so, at the
  // moment the caller could still fix it in the same breath.
  describe("config health on a write", () => {
    test("enabling the contact gate with no endpoint comes back on the write", async () => {
      const r = await agentSettingsSet(
        principal(tenantId),
        {
          agent_id: String(healthyAgent),
          // Storable and fail-closed: the reader normalizes a missing URL to null and leaves `enabled`
          // alone, and the runtime then refuses every message. Nothing about the write says so.
          // `includeMessageText` is on so the same write also leaves an ADVISORY behind (the unlock
          // flow and the handoff, which ships on, want opposite things from a refusal) — the next
          // test is about what happens to that one.
          contactAuth: { enabled: true, includeMessageText: true },
          dry_run: false,
        },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const health = r.data.configHealth as {
        healthy: boolean;
        issues: { key: string; severity: string }[];
        unchecked: string[];
      };
      expect(health.healthy).toBe(false);
      const noUrl = health.issues.find((i) => i.key === "contactAuthNoUrl");
      expect(noUrl?.severity).toBe("blocking");
      // A write never waits on Chatwoot, and says so rather than implying it looked.
      expect(health.unchecked).toContain("chatwootOutOfOffice");
    });

    // NOTE: The write has already COMMITTED by the time this runs, so a rejection here would replace a
    // successful apply with an error, and a client reading that error retries, duplicating a create, a
    // clone or an import. Driven through an agent read that rejects, which is what an id nobody can
    // resolve produces.
    test("a health read that fails does not turn a successful write into an error", async () => {
      const after = await configHealthAfterWrite(
        ctx(tenantId),
        99_999_999_999n,
        appDb,
      );
      expect(after.configHealth.healthy).toBeNull();
      expect(after.configHealth.unchecked).toContain("configHealth");
      // Absent, never clean: an empty issue list next to `healthy: null` says nobody looked.
      expect(after.configHealth.issues).toEqual([]);
    });

    // ALL SIX WRITES, not just the one. They share a helper and a call shape, which is exactly the
    // argument that reads as sufficient right up until one of them is written without it — the
    // block is a promise the tool's own contract makes, so each tool has to keep it.
    //
    // Every arm applies for real (`dry_run: false`) against an agent whose model is unconfigured, so
    // the answer is the same non-empty one everywhere and a tool that dropped the block shows up as
    // `undefined` rather than as a different-but-plausible reading.
    test("every agent write that applies carries the block", async () => {
      const blockOf = (r: Awaited<ReturnType<typeof agentSettingsSet>>) =>
        r.ok
          ? (r.data.configHealth as { healthy: boolean | null } | undefined)
          : undefined;
      const p = principal(tenantId);
      const created = await agentCreate(
        p,
        { name: `written-${process.pid}`, dry_run: false },
        { base: appDb },
      );
      expect(blockOf(created)?.healthy).toBe(false);
      const newId = String(
        (created.ok ? (created.data.agent as { id: string }) : { id: "0" }).id,
      );

      const updated = await agentUpdate(
        p,
        { agent_id: newId, name: `renamed-${process.pid}`, dry_run: false },
        { base: appDb },
      );
      expect(blockOf(updated)?.healthy).toBe(false);

      const cloned = await agentClone(
        p,
        { agent_id: newId, name: `cloned-${process.pid}`, dry_run: false },
        { base: appDb },
      );
      expect(blockOf(cloned)?.healthy).toBe(false);

      const grants = await agentToolsSet(
        p,
        { agent_id: newId, grants: [], dry_run: false },
        { base: appDb },
      );
      expect(blockOf(grants)?.healthy).toBe(false);

      const settings = await agentSettingsSet(
        p,
        { agent_id: newId, stt: { enabled: false }, dry_run: false },
        { base: appDb },
      );
      expect(blockOf(settings)?.healthy).toBe(false);

      const imported = await agentImport(
        p,
        {
          export: {
            version: AGENT_EXPORT_VERSION,
            kind: AGENT_EXPORT_KIND,
            agent: {
              name: `imported-${process.pid}`,
              systemPrompt: "x",
              // The bag an export is allowed to carry, and the reason this whole family of checks
              // exists: `agentExportSchema` takes an arbitrary record here.
              modelConfig: {},
              settings: {},
              transferWithSummary: false,
              businessHours: null,
              followUpHours: null,
              tools: [],
              credentials: [],
            },
          },
          dry_run: false,
        },
        { base: appDb },
      );
      expect(blockOf(imported)?.healthy).toBe(false);
    });

    test("advisory issues are counted but do not ride along on a write", async () => {
      // The gate above is still enabled from the previous test, forwarding the message text while
      // the handoff (on by default) gives the conversation away on the first refusal: that raises
      // `contactAuthUnlockHandoff`, which is advisory — two legitimate switches, not damage.
      const after = await configHealthAfterWrite(
        ctx(tenantId),
        healthyAgent,
        appDb,
      );
      expect(after.configHealth.counts.advisory).toBeGreaterThanOrEqual(1);
      expect(
        after.configHealth.issues.some((i) => i.severity === "advisory"),
      ).toBe(false);
    });

    // The endpoint warnings follow the endpoint STAGE: a rule alone never asks it, a rule with the
    // endpoint after it does, and then a missing URL refuses everything the rule lets through.
    test("a rule with the endpoint after it and no URL is reported; the rule alone is not", async () => {
      const noUrlAfter = async (askEndpointAfterRule: boolean) => {
        const r = await agentSettingsSet(
          principal(tenantId),
          {
            agent_id: String(healthyAgent),
            contactAuth: {
              enabled: true,
              rule: { kind: "label", label: "suporte" },
              askEndpointAfterRule,
              url: null,
            },
            dry_run: false,
          },
          { base: appDb },
        );
        expect(r.ok).toBe(true);
        if (!r.ok) return null;
        const health = r.data.configHealth as { issues: { key: string }[] };
        return health.issues.some((i) => i.key === "contactAuthNoUrl");
      };
      expect(await noUrlAfter(true)).toBe(true);
      expect(await noUrlAfter(false)).toBe(false);
    });

    // A monitoring agent runs only the rule, before it arms an observation: no endpoint is asked, so
    // an endpoint-only gate with no URL is not a gate that refuses everything there.
    test("a monitoring agent's endpoint-only gate with no URL is reported, since it asks the endpoint too", async () => {
      const noUrlOn = async (mode: "monitoring" | "production") => {
        await suDb.agent.update({
          where: { id: healthyAgent },
          data: { mode },
        });
        const r = await agentSettingsSet(
          principal(tenantId),
          {
            agent_id: String(healthyAgent),
            contactAuth: { enabled: true, rule: null, url: null },
            dry_run: false,
          },
          { base: appDb },
        );
        expect(r.ok).toBe(true);
        if (!r.ok) return null;
        const health = r.data.configHealth as { issues: { key: string }[] };
        return health.issues.some((i) => i.key === "contactAuthNoUrl");
      };
      try {
        expect(await noUrlOn("monitoring")).toBe(true);
        expect(await noUrlOn("production")).toBe(true);
      } finally {
        await suDb.agent.update({
          where: { id: healthyAgent },
          data: { mode: "production" },
        });
      }
    });
  });
});

// The same reading on an install whose ENCRYPTION_KEY was rotated past some entries: each field,
// the tenant's tracing and each MCP connection the agent dials names the entry to enter again, and
// the console's REST reading and the MCP tool give the same list.
describe.skipIf(!dbUp)(
  "config-health — a credential the current key cannot decrypt",
  () => {
    let tid = 0n;
    let agentId = 0n;
    let modelRef = "";
    let staleFollowUp = "";
    let staleLangfuse = "";
    let staleMcp = "";
    let ungrantedMcp = "";

    beforeAll(async () => {
      tid = (
        await suDb.tenant.create({
          data: { name: "CHU", slug: `ch-undecryptable-${process.pid}` },
        })
      ).id;
      const entry = async (name: string, kind: string, secret: string) =>
        formatVaultRef(
          String(
            (
              await suDb.vaultEntry.create({
                data: { tenantId: tid, name, kind, secret },
              })
            ).id,
          ),
        );
      modelRef = await entry("model", "openai", encryptJson("sk-live"));
      staleFollowUp = await entry(
        "follow-up",
        "openai",
        encryptedUnderAnotherKey("sk-old"),
      );
      staleLangfuse = await entry(
        "langfuse",
        "langfuse",
        encryptedUnderAnotherKey({ publicKey: "pk", secretKey: "sk" }),
      );
      staleMcp = await entry(
        "crm-token",
        "bearer_token",
        encryptedUnderAnotherKey("tok"),
      );
      ungrantedMcp = await entry(
        "unused-token",
        "bearer_token",
        encryptedUnderAnotherKey("tok"),
      );
      await suDb.tenant.update({
        where: { id: tid },
        data: {
          settings: {
            langfuse: { enabled: true, credentialRef: staleLangfuse },
          },
        },
      });
      agentId = (
        await suDb.agent.create({
          data: {
            tenantId: tid,
            name: "Rotated",
            systemPrompt: "p",
            modelConfig: {
              provider: "openai",
              model: "gpt-4o-mini",
              credentialRef: modelRef,
            },
            settings: {
              followUp: { enabled: true },
              followUpModel: {
                provider: "openai",
                model: "gpt-4o-mini",
                credentialRef: staleFollowUp,
              },
            },
          },
        })
      ).id;
      const conn = async (name: string, credentialRef: string) =>
        suDb.mcpServerConnection.create({
          data: {
            tenantId: tid,
            name,
            transport: "streamableHttp",
            url: "https://mcp.example.com/mcp",
            credentialRef,
          },
        });
      const crm = await conn("crm", staleMcp);
      await conn("unused", ungrantedMcp);
      await suDb.agentToolSelection.create({
        data: {
          tenantId: tid,
          agentId,
          source: "MCP",
          mcpServerConnectionId: crm.id,
          knowledgeBaseIds: [],
          enabledTools: ["lookup_order"],
        },
      });
    });

    afterAll(async () => {
      if (tid) await suDb.tenant.delete({ where: { id: tid } });
    });

    const undecryptable = (
      issues: {
        key: string;
        undecryptable?: boolean;
        vaultId?: string;
        mcpConnectionName?: string;
      }[],
    ) =>
      issues
        .filter((i) => i.undecryptable)
        .map((i) => ({
          key: i.key,
          vaultId: i.vaultId,
          ...(i.mcpConnectionName ? { mcp: i.mcpConnectionName } : {}),
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
    const idOf = (ref: string) => ref.slice("vault:".length);

    test("names each entry, and nothing the agent does not read", async () => {
      const h = await readAgentConfigHealth(ctx(tid), agentId, {
        base: appDb,
        live: false,
      });
      expect(undecryptable(h.issues)).toEqual([
        { key: "followUpModel", vaultId: idOf(staleFollowUp) },
        { key: "langfuse", vaultId: idOf(staleLangfuse) },
        { key: "mcpCredential", vaultId: idOf(staleMcp), mcp: "crm" },
      ]);
      const mcp = h.issues.find((i) => i.key === "mcpCredential");
      expect(mcp?.message).toContain("“crm”");
      expect(mcp?.severity).toBe("degraded");
    });

    test("the MCP tool answers the same list", async () => {
      const r = await agentConfigHealth(
        principal(tid),
        { agent_id: String(agentId) },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const health = r.data.health as {
        issues: Parameters<typeof undecryptable>[0];
      };
      expect(undecryptable(health.issues)).toEqual([
        { key: "followUpModel", vaultId: idOf(staleFollowUp) },
        { key: "langfuse", vaultId: idOf(staleLangfuse) },
        { key: "mcpCredential", vaultId: idOf(staleMcp), mcp: "crm" },
      ]);
    });

    // A key rotation must not lock the editor: the write boundary judges a value it cannot read as
    // neither fitting nor unfit, and the reading afterwards names it.
    test("a write naming it is accepted, and the reading names it on the model", async () => {
      const r = await agentUpdate(
        principal(tid),
        {
          agent_id: String(agentId),
          model_config: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: staleFollowUp,
          },
          dry_run: false,
        },
        { base: appDb },
      );
      expect(r.ok).toBe(true);
      try {
        const h = await readAgentConfigHealth(ctx(tid), agentId, {
          base: appDb,
          live: false,
        });
        const model = h.issues.find((i) => i.key === "model");
        expect(model).toMatchObject({
          undecryptable: true,
          vaultId: idOf(staleFollowUp),
          severity: "blocking",
        });
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: {
            modelConfig: {
              provider: "openai",
              model: "gpt-4o-mini",
              credentialRef: modelRef,
            },
          },
        });
      }
    });

    // What the turn dials, and only that: a disabled connection and a grant with no tool selected are
    // never read by a turn.
    test("a disabled connection or a grant with no tool is not judged", async () => {
      const crm = await suDb.mcpServerConnection.findFirstOrThrow({
        where: { tenantId: tid, name: "crm" },
      });
      const read = async () =>
        (
          await readAgentConfigHealth(ctx(tid), agentId, {
            base: appDb,
            live: false,
          })
        ).issues.some((i) => i.key === "mcpCredential");
      await suDb.mcpServerConnection.update({
        where: { id: crm.id },
        data: { enabled: false },
      });
      const disabled = await read();
      await suDb.mcpServerConnection.update({
        where: { id: crm.id },
        data: { enabled: true },
      });
      await suDb.agentToolSelection.updateMany({
        where: { agentId, mcpServerConnectionId: crm.id },
        data: { enabledTools: [] },
      });
      const noTool = await read();
      await suDb.agentToolSelection.updateMany({
        where: { agentId, mcpServerConnectionId: crm.id },
        data: { enabledTools: ["lookup_order"] },
      });
      expect({ disabled, noTool, restored: await read() }).toEqual({
        disabled: false,
        noTool: false,
        restored: true,
      });
    });

    test("a voice agent still names the MCP credential its calls use", async () => {
      await suDb.agent.update({
        where: { id: agentId },
        data: { kind: "voice" },
      });
      try {
        const h = await readAgentConfigHealth(ctx(tid), agentId, {
          base: appDb,
          live: false,
        });
        expect(undecryptable(h.issues)).toEqual([
          { key: "mcpCredential", vaultId: idOf(staleMcp), mcp: "crm" },
        ]);
      } finally {
        await suDb.agent.update({
          where: { id: agentId },
          data: { kind: "text" },
        });
      }
    });

    test("the tool catalog carries a connection's vault ref, never a literal one", async () => {
      const legacy = await suDb.mcpServerConnection.create({
        data: {
          tenantId: tid,
          name: "legacy",
          transport: "streamableHttp",
          url: "https://mcp.example.com/mcp",
          credentialRef: "sk-literal-secret-from-before-refs",
        },
      });
      try {
        const view = await getAgentToolSelections(ctx(tid), agentId, appDb);
        const refs = Object.fromEntries(
          view.catalog.mcpConnections.map((c) => [c.name, c.credentialRef]),
        );
        expect(refs).toEqual({
          crm: staleMcp,
          unused: ungrantedMcp,
          legacy: null,
        });
      } finally {
        await suDb.mcpServerConnection.delete({ where: { id: legacy.id } });
      }
    });

    test("tracing off is not judged", async () => {
      await suDb.tenant.update({
        where: { id: tid },
        data: {
          settings: {
            langfuse: { enabled: false, credentialRef: staleLangfuse },
          },
        },
      });
      try {
        const h = await readAgentConfigHealth(ctx(tid), agentId, {
          base: appDb,
          live: false,
        });
        expect(h.issues.some((i) => i.key === "langfuse")).toBe(false);
      } finally {
        await suDb.tenant.update({
          where: { id: tid },
          data: {
            settings: {
              langfuse: { enabled: true, credentialRef: staleLangfuse },
            },
          },
        });
      }
    });
  },
);

// A Google Calendar credential Google refuses is invisible in the configuration: the token is
// stored and valid, and only the answers to the calls say the OAuth client lacks the AI agent flag
// or that every write waits for a person's approval. The reading takes it from the recorded calls.
describe.skipIf(!dbUp)("agent configuration health: Google credentials", () => {
  let tid = 0n;
  let agentId = 0n;
  let calendarRef = "";
  let instanceId = 0n;
  const usage = (
    outcome: "ok" | "unauthorized" | "approval_required",
    write?: boolean,
  ) =>
    recordGoogleMcpUsage(
      tid,
      calendarRef,
      {
        record: {
          product: "calendar",
          endpoint: "v1self",
          tool: write ? "create_event" : "list_events",
          outcome,
        },
        ...(write
          ? {
              write:
                outcome === "ok"
                  ? { ok: true as const }
                  : { ok: false as const, cause: "agent_policy" as const },
            }
          : {}),
      },
      appDb,
    );
  const googleIssues = async () =>
    (
      await readAgentConfigHealth(ctx(tid), agentId, {
        base: appDb,
        live: false,
      })
    ).issues.filter((i) => i.key === "googleCredential");

  beforeAll(async () => {
    tid = (
      await suDb.tenant.create({
        data: { name: "CH-G", slug: `ch-g-${process.pid}` },
      })
    ).id;
    const entry = await suDb.vaultEntry.create({
      data: {
        tenantId: tid,
        name: "agenda-clinica",
        kind: "google_oauth",
        secret: encryptJson({ refreshToken: "r" }),
      },
    });
    calendarRef = formatVaultRef(String(entry.id));
    agentId = (
      await suDb.agent.create({
        data: {
          tenantId: tid,
          name: "Agenda",
          systemPrompt: "p",
          modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        },
      })
    ).id;
    instanceId = (
      await suDb.integrationInstance.create({
        data: {
          tenantId: tid,
          catalogType: "GOOGLE_CALENDAR_MCP",
          name: "Agenda da clínica",
          credentialRef: calendarRef,
          config: { calendarIds: ["primary"] },
        },
      })
    ).id;
    await suDb.agentToolSelection.create({
      data: {
        tenantId: tid,
        agentId,
        source: "INTEGRATION",
        integrationInstanceId: instanceId,
        knowledgeBaseIds: [],
        enabledTools: ["calendar_list_events"],
      },
    });
  });

  afterAll(async () => {
    if (tid) await suDb.tenant.delete({ where: { id: tid } });
  });

  test("nothing recorded, nothing reported", async () => {
    expect(await googleIssues()).toEqual([]);
  });

  test("a refused token names the integration and the flag, until a call is answered", async () => {
    await usage("unauthorized");
    const [issue] = await googleIssues();
    expect(issue).toMatchObject({
      severity: "degraded",
      googleProblem: "token_refused",
      integrationName: "Agenda da clínica",
    });
    expect(issue?.message).toContain("AI-powered agent");
    expect(issue?.message).toContain("agenda-clinica");
    const r = await agentConfigHealth(
      principal(tid),
      { agent_id: String(agentId) },
      { base: appDb },
    );
    expect(r.ok && JSON.stringify(r.data)).toContain("token_refused");
    await usage("ok");
    expect(await googleIssues()).toEqual([]);
  });

  test("writes held for approval are reported until a write goes through", async () => {
    await usage("approval_required", true);
    expect((await googleIssues()).map((i) => i.googleProblem)).toEqual([
      "agent_policy",
    ]);
    await usage("ok", true);
    expect(await googleIssues()).toEqual([]);
  });

  // The approval a person gave on the credential, for the account connected to it.
  const approval = async (over: {
    daysAgo: number;
    refusedDaysAgo?: number;
    account?: string;
    tools?: string[];
  }) => {
    const ago = (d: number) => new Date(Date.now() - d * 86_400_000);
    const vaultEntryId = BigInt(calendarRef.replace("vault:", ""));
    await suDb.vaultEntry.update({
      where: { id: vaultEntryId },
      data: {
        secret: encryptJson({
          clientId: "c",
          refreshToken: "r",
          email: "a@example.com",
        }),
      },
    });
    await suDb.agentToolSelection.updateMany({
      where: { agentId },
      data: { enabledTools: over.tools ?? ["calendar_create_event"] },
    });
    const email = over.account ?? "a@example.com";
    await suDb.googleToolApproval.deleteMany({ where: { vaultEntryId } });
    await suDb.googleToolApproval.create({
      data: {
        tenantId: tid,
        vaultEntryId,
        tool: "create_event",
        accountKey: `email:${email}`,
        oauthClientId: "c",
        googleAccount: email,
        approvedAt: ago(over.daysAgo),
        ...(over.refusedDaysAgo !== undefined
          ? { lastRefusedAt: ago(over.refusedDaysAgo) }
          : {}),
      },
    });
  };
  const approvalIssues = async () =>
    (
      await readAgentConfigHealth(ctx(tid), agentId, {
        base: appDb,
        live: false,
      })
    ).issues.filter((i) => i.googleProblem?.startsWith("approval_"));

  test("an integration pointed at a credential that is not Google's reads as before, with no approval of its own", async () => {
    const plain = await suDb.vaultEntry.create({
      data: {
        tenantId: tid,
        name: "chave-avulsa",
        kind: "generic",
        secret: encryptJson("uma-chave"),
      },
    });
    const point = (credentialRef: string) =>
      suDb.integrationInstance.update({
        where: { id: instanceId },
        data: { credentialRef },
      });
    await point(formatVaultRef(String(plain.id)));
    try {
      expect(await approvalIssues()).toEqual([]);
    } finally {
      await point(calendarRef);
    }
  });

  test("an approval near its estimated end is an advisory with the date", async () => {
    await approval({ daysAgo: 70 });
    expect(await approvalIssues()).toEqual([]);
    await approval({ daysAgo: 80 });
    const [soon] = await approvalIssues();
    expect(soon).toMatchObject({
      key: "googleApproval",
      severity: "advisory",
      googleProblem: "approval_expiring",
    });
    const date = new Date(Date.now() + 10 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(soon?.approvalExpiresAt).toStartWith(date);
    expect(soon?.message).toContain(date);
    await approval({ daysAgo: 95 });
    expect((await approvalIssues())[0]).toMatchObject({
      severity: "advisory",
      googleProblem: "approval_expired",
    });
  });

  test("a refusal after the approval is a fault, whatever the date says", async () => {
    await approval({ daysAgo: 5, refusedDaysAgo: 1 });
    expect(await approvalIssues()).toMatchObject([
      {
        key: "googleCredential",
        severity: "degraded",
        googleProblem: "approval_refused",
      },
    ]);
  });

  test("a refusal with no call for a week stops counting, and the date speaks again", async () => {
    await approval({ daysAgo: 20, refusedDaysAgo: 6 });
    expect((await approvalIssues()).map((i) => i.googleProblem)).toEqual([
      "approval_refused",
    ]);
    await approval({ daysAgo: 20, refusedDaysAgo: 8 });
    expect(await approvalIssues()).toEqual([]);
    await approval({ daysAgo: 80, refusedDaysAgo: 8 });
    expect((await approvalIssues()).map((i) => i.googleProblem)).toEqual([
      "approval_expiring",
    ]);
  });

  test("another account's approval, or an agent that does not book, raises nothing", async () => {
    await approval({ daysAgo: 95, account: "b@example.com" });
    expect(await approvalIssues()).toEqual([]);
    await approval({ daysAgo: 95, tools: ["calendar_list_events"] });
    expect(await approvalIssues()).toEqual([]);
    await suDb.googleToolApproval.deleteMany({ where: { tenantId: tid } });
  });

  test("a tool still refused is told when another one was accepted since", async () => {
    await approval({
      daysAgo: 1,
      tools: ["calendar_create_event", "calendar_cancel_event"],
    });
    const vaultEntryId = BigInt(calendarRef.replace("vault:", ""));
    const change = await suDb.googleToolApproval.create({
      data: {
        tenantId: tid,
        vaultEntryId,
        tool: "update_event",
        accountKey: "email:a@example.com",
        oauthClientId: "c",
        googleAccount: "a@example.com",
        lastRefusedAt: new Date(Date.now() - 3_600_000),
      },
    });
    await usage("ok", true);
    const told = async () => (await googleIssues()).map((i) => i.googleProblem);
    expect(await told()).toEqual(["agent_policy"]);
    // Told once, also while the credential's own warning stands.
    await usage("approval_required", true);
    expect(await told()).toEqual(["agent_policy"]);
    await usage("ok", true);
    await suDb.agentToolSelection.updateMany({
      where: { agentId },
      data: { enabledTools: ["calendar_create_event"] },
    });
    expect(await told()).toEqual([]);
    await suDb.agentToolSelection.updateMany({
      where: { agentId },
      data: { enabledTools: ["calendar_cancel_event"] },
    });
    expect(await told()).toEqual(["agent_policy"]);
    await suDb.googleToolApproval.update({
      where: { id: change.id },
      data: { lastRefusedAt: new Date(Date.now() - 8 * 86_400_000) },
    });
    expect(await told()).toEqual([]);
    await suDb.googleToolApproval.deleteMany({ where: { tenantId: tid } });
  });

  test("the connection test neither leaves nor clears a refusal on the approvals", async () => {
    await approval({ daysAgo: 1, tools: ["calendar_create_event"] });
    const vaultEntryId = BigInt(calendarRef.replace("vault:", ""));
    const access = {
      accessToken: "tok",
      email: "a@example.com",
      sub: null,
      clientId: "c",
    };
    const connectionTest = async (held: boolean) => {
      const fake = fakeGoogleCalendar();
      fake.refuse = (tool) =>
        held && tool === "create_event" ? "approval" : null;
      const r = await testGoogleConnection(
        ctx(tid),
        vaultEntryId,
        { calendarId: "c1@example.com" },
        appDb,
        {
          fetchImpl: fake.fetchImpl,
          assertSafe: async () => undefined,
          resolveToken: async () => "tok",
        },
      );
      expect(r.ok).toBe(!held);
    };
    const told = async () => (await googleIssues()).map((i) => i.googleProblem);
    const booking = async () =>
      (
        await readGoogleApprovalStatus(
          ctx(tid),
          vaultEntryId,
          { ...access, refreshToken: "r" } as unknown as Parameters<
            typeof readGoogleApprovalStatus
          >[2],
          "en",
          appDb,
        )
      ).tools[0]?.state;

    // Held, fixed at Google, and tested again.
    await suDb.googleToolApproval.deleteMany({ where: { tenantId: tid } });
    await connectionTest(true);
    expect(await told()).toEqual(["agent_policy"]);
    await connectionTest(false);
    expect([await told(), await booking()]).toEqual([[], "none"]);

    await recordGoogleMcpUsage(
      tid,
      calendarRef,
      {
        record: {
          product: "calendar",
          endpoint: "v1self",
          tool: "create_event",
          outcome: "approval_required",
        },
        write: { ok: false, cause: "agent_policy" },
        account: access,
      },
      appDb,
    );
    await connectionTest(false);
    expect([await told(), await booking()]).toEqual([["agent_policy"], "held"]);

    await approval({ daysAgo: 1, tools: ["calendar_create_event"] });
    await connectionTest(true);
    expect(await booking()).toBe("approved");
    await connectionTest(false);
    await suDb.googleToolApproval.deleteMany({ where: { tenantId: tid } });
  });

  test("a voice agent, which books by the same Calendar tools, is warned too", async () => {
    await usage("approval_required", true);
    await suDb.agent.update({
      where: { id: agentId },
      data: { kind: "voice" },
    });
    try {
      expect((await googleIssues()).map((i) => i.googleProblem)).toEqual([
        "agent_policy",
      ]);
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { kind: "text" },
      });
      await usage("ok", true);
    }
  });

  test("an integration the agent is not granted is not its problem", async () => {
    await usage("unauthorized");
    await suDb.agentToolSelection.updateMany({
      where: { agentId },
      data: { enabledTools: [] },
    });
    try {
      expect(await googleIssues()).toEqual([]);
    } finally {
      await suDb.agentToolSelection.updateMany({
        where: { agentId },
        data: { enabledTools: ["calendar_list_events"] },
      });
      await usage("ok");
    }
  });
});
