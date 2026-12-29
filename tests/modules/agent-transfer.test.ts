import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { PrismaClient } from "@/../generated/prisma/client";
import config from "@/config";
import { normalizeToolName } from "@/graph/tools/toolName";
import type { TenantContext } from "@/lib/tenancy";
import {
  assertSettingsProtectedLabels,
  assertSettingsRemovedFields,
  assertSettingsRetiredLabelKeys,
} from "@/modules/agents/service";
import { TOOL_INSTRUCTIONS_MAX } from "@/modules/agents/text-caps";
import {
  ALLOWED_LABELS_MAX,
  PROTECTED_LABELS_MAX,
} from "@/modules/agents/tool-guidance";
import {
  type AgentExport,
  configBusinessHoursId,
  EXPORTED_COMPONENT_KEYS,
  exportAgent,
  importAgent,
  remapConfigBusinessHoursIdToName,
} from "@/modules/agents/transfer";
import { documentStarter } from "@/modules/documents/starters";
import { createDocumentTemplate } from "@/modules/documents/templates";
import { dbProbeFailed } from "@/tests/db-gate";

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
let agentId = 0n;

function ctx(): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Which schedule an integration config points at, decided in one place because the export asks it
// twice (once to BUNDLE the schedule, once to rewrite the id to a portable NAME), and two different
// answers would leave a bundle whose config still carries a destination-invalid id.
//
// The padded row is the one that matters. `resolveBusinessHoursId` in the Calendar toolpack trims
// before reading, so `" 7 "` is a WORKING configuration pointing at schedule 7; a reader here that
// refused it would drop from the export a schedule the tool actually uses. Trimmed, then bounded.
describe("the schedule an integration config references", () => {
  test("a plain id, and the padded spelling the runtime already accepts", () => {
    expect(configBusinessHoursId({ businessHoursId: "7" })).toBe(7n);
    expect(configBusinessHoursId({ businessHoursId: " 7 " })).toBe(7n);
    expect(configBusinessHoursId({ businessHoursId: "007" })).toBe(7n);
  });

  test("no reference at all", () => {
    for (const config of [
      null,
      {},
      { businessHoursId: "" },
      { businessHoursId: "   " },
      { businessHoursId: null },
      { businessHoursId: 7 },
    ]) {
      expect(configBusinessHoursId(config)).toBeNull();
    }
  });

  test("a value BigInt would convert but a bigint column would not", () => {
    for (const raw of ["99999999999999999999", "0x7", "+7", "1e3", "-7"]) {
      expect(configBusinessHoursId({ businessHoursId: raw })).toBeNull();
    }
  });

  // …and the rewrite reads the SAME answer, so a padded ref leaves as a name like any other.
  test("the id→name rewrite resolves what the bundling resolves", () => {
    const names = new Map([["7", "Clinic hours"]]);
    expect(
      remapConfigBusinessHoursIdToName({ businessHoursId: " 7 " }, names),
    ).toEqual({ businessHoursId: "Clinic hours" });
    expect(
      remapConfigBusinessHoursIdToName({ businessHoursId: "7" }, names),
    ).toEqual({ businessHoursId: "Clinic hours" });
    // An id no bundled schedule matches is left exactly as it was, config and all.
    const untouched = { businessHoursId: "9", timeZone: "UTC" };
    expect(remapConfigBusinessHoursIdToName(untouched, names)).toBe(untouched);
  });
});

// A dry run discloses every component array a bundle can carry, and the list is read off the
// schema so it cannot forget one. Code tools are one of them.
describe("the component arrays a bundle can carry", () => {
  test("include code tools", () => {
    expect(EXPORTED_COMPONENT_KEYS).toContain("codeTools");
  });
});

describe.skipIf(!dbUp)("agent export/import", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "XF", slug: `xf-${process.pid}` },
    });
    tenantId = t.id;
    const td = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "lookup_order",
        label: "Lookup order",
        method: "GET",
        urlTemplate: "https://api.example.com/o/{{id}}",
        allowedHosts: ["api.example.com"],
        credentialRef: "shop-key",
      },
    });
    const kb = await suDb.knowledgeBase.create({
      data: { tenantId, name: "FAQ" },
    });
    // The agent stores credentialRefs in the real `vault:<id>` form; export translates id → name
    // (portable) and import translates name → id in the target tenant.
    const llmKey = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: "x" },
      select: { id: true },
    });
    const ttsKey = await suDb.vaultEntry.create({
      data: { tenantId, name: "tts-key", secret: "x" },
      select: { id: true },
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Vendedora",
        systemPrompt: "Você vende bem.",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${llmKey.id}`,
        },
        settings: {
          // NOTE: TWO credentials in one block: the voice engine's and the speech rewrite's own
          // model. A per-block loop misses the second, and then export refuses the whole agent (a
          // tenant-local vault:<id> survives into the file) while import cannot rewire it.
          tts: {
            mode: "never",
            credentialRef: `vault:${ttsKey.id}`,
            normalize: true,
            normalizeProvider: "openai",
            normalizeCredentialRef: `vault:${llmKey.id}`,
          },
          // NOTE: A credential path outside the shared list survives translation, and the leak
          // defense then fails this export with "unresolved vault reference".
          guardrails: {
            enabled: true,
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${llmKey.id}`,
          },
        },
      },
    });
    agentId = agent.id;
    await suDb.agentToolSelection.createMany({
      data: [
        {
          tenantId,
          agentId,
          source: "HTTP",
          toolDefinitionId: td.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId,
          agentId,
          source: "RAG",
          enabledTools: ["search_knowledge"],
          knowledgeBaseIds: [kb.id],
        },
      ],
    });
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "agent_tool_selections",
        "agents",
        "tool_definitions",
        "knowledge_bases",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("export references by name and carries no secret value", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    expect(exp.kind).toBe("fazer-ai.agent");
    expect(exp.agent.name).toBe("Vendedora");
    // credentialRef is a NAME, not a secret
    expect(exp.agent.modelConfig.credentialRef).toBe("llm-key");
    const http = exp.agent.tools.find((g) => g?.source === "HTTP");
    expect(http && "tool" in http && http.tool).toBe("lookup_order");
    const rag = exp.agent.tools.find((g) => g?.source === "RAG");
    expect(rag && "knowledgeBases" in rag && rag.knowledgeBases).toEqual([
      "FAQ",
    ]);
    // No raw vault names leak as secrets; serialized form has no sk- material.
    expect(JSON.stringify(exp)).not.toMatch(/sk-[A-Za-z0-9]{16}/);
    // And no tenant-local `vault:<id>` survives translation (the export guard backstops this).
    expect(JSON.stringify(exp)).not.toContain("vault:");
    // Both credentials of the tts block, by name.
    const tts = (exp.agent.settings as Record<string, Record<string, unknown>>)
      .tts;
    expect(tts?.credentialRef).toBe("tts-key");
    expect(tts?.normalizeCredentialRef).toBe("llm-key");
    const guardrails = (
      exp.agent.settings as Record<string, Record<string, unknown>>
    ).guardrails;
    expect(guardrails?.credentialRef).toBe("llm-key");
  });

  // A hand-written export is operator input like any other, and it lands through a third write path.
  // The host list is reduced to hosts there too, or an imported bundle reintroduces exactly what the
  // editor and the update path were taught not to store.
  test("an imported host list is reduced to hosts before it is stored", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora importada",
        settings: {
          ...exp.agent.settings,
          sendImage: {
            allowedHosts: [
              "https://usuario:senha-secreta@cdn.loja.com.br/x.png?sig=deadbeef",
            ],
          },
        },
      },
    };
    const { agent } = await importAgent(ctx(), imported, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    expect(
      (
        (row.settings as Record<string, unknown>).sendImage as {
          allowedHosts: string[];
        }
      ).allowedHosts,
    ).toEqual(["cdn.loja.com.br"]);
    expect(JSON.stringify(row.settings)).not.toContain("senha-secreta");
  });

  // Direct writes REFUSE over-cap operator prose so nobody loses text without being told. An import
  // is a payload authored somewhere else, and refusing the whole bundle over a long note would be a
  // worse trade than the one this path already makes everywhere else: normalize, and say what was
  // normalized. Clamping here is also what keeps the imported agent saveable afterwards.
  test("an imported note over the cap is clamped before storage, with a warning naming the field", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora prolixa",
        settings: {
          ...exp.agent.settings,
          handoff: {
            mode: "route",
            instructions: "i".repeat(TOOL_INSTRUCTIONS_MAX + 40),
          },
        },
      },
    };
    const { agent, warnings } = await importAgent(ctx(), imported, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const ho = (row.settings as Record<string, unknown>).handoff as Record<
      string,
      unknown
    >;
    expect((ho.instructions as string).length).toBe(TOOL_INSTRUCTIONS_MAX);
    expect(ho.mode).toBe("route");
    const w = warnings.find((x) => x.code === "guidanceClipped");
    expect(w?.params?.field).toBe("handoff.instructions");
    expect(w?.params?.max).toBe(TOOL_INSTRUCTIONS_MAX);
  });

  // A BUNDLE IS A FILE, and it can be exported today and imported in a year. The migration repairs
  // the rows that exist when it runs; nothing repairs a backup, so restoring one taken before the
  // rename would come back missing the tool, the one failure a backup exists to prevent. And the
  // precondition is worse than the grant: the runtime matches by whatever name it finds, so it goes
  // inert while the editor still shows it, and the write boundary then refuses the agent's next
  // settings save because it checks the key against the native catalog.
  test("a bundle carrying the pre-rename native name imports as the new one", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora antiga",
        settings: {
          ...exp.agent.settings,
          toolGuidance: { assign_label: "só clientes premium" },
          toolPreconditions: {
            assign_label: { kind: "attribute", scope: "contact", key: "cpf" },
          },
        },
        tools: [
          {
            source: "NATIVE" as const,
            enabledTools: ["assign_label", "handoff_to_human"],
          },
        ],
      },
    };
    const { agent, warnings } = await importAgent(
      ctx(),
      imported as never,
      appDb,
    );
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const settings = row.settings as Record<string, Record<string, unknown>>;
    expect(settings.toolGuidance).toEqual({
      set_labels: "só clientes premium",
    });
    expect(settings.toolPreconditions).toEqual({
      set_labels: { kind: "attribute", scope: "contact", key: "cpf" },
    });
    const native = await suDb.agentToolSelection.findFirstOrThrow({
      where: { agentId: BigInt(agent.id), source: "NATIVE" },
      select: { enabledTools: true },
    });
    expect(native.enabledTools).toEqual(["set_labels", "handoff_to_human"]);
    // A rename is not an unknown name: nothing to warn about.
    expect(
      warnings.find((w) => w.code === "nativeToolUnknown"),
    ).toBeUndefined();
  });

  test("a bundle naming BOTH the old and the new name grants it once", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const { agent } = await importAgent(
      ctx(),
      {
        ...exp,
        agent: {
          ...exp.agent,
          name: "Vendedora dupla",
          tools: [
            {
              source: "NATIVE" as const,
              enabledTools: ["assign_label", "set_labels"],
            },
          ],
        },
      } as never,
      appDb,
    );
    const native = await suDb.agentToolSelection.findFirstOrThrow({
      where: { agentId: BigInt(agent.id), source: "NATIVE" },
      select: { enabledTools: true },
    });
    expect(native.enabledTools).toEqual(["set_labels"]);
  });

  // Import is the only path that carries a `__proto__` key as far as `agent.create` (it copies the
  // settings bag verbatim, values `z.unknown()`, own keys intact), and Prisma's JSON rebuild drops it
  // there. Nothing in src/ enforces this, so this assertion does, on the RAW jsonb: a value stored
  // and not decoded would look identical in the Prisma row. The payload is parsed because
  // `__proto__:` in an object literal sets the prototype. Why this makes the MCP tombstone moot:
  // docs/mcp.md, "Write tools".
  test("an imported tool rule named `__proto__` never reaches storage (Prisma drops it)", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora proto",
        settings: {
          ...exp.agent.settings,
          toolPreconditions: JSON.parse(
            '{"__proto__":{"kind":"attribute","scope":"contact","key":"x"},"handoff_to_human":{"kind":"attribute","scope":"contact","key":"cpf"}}',
          ),
          toolGuidance: JSON.parse(
            '{"__proto__":"nunca","constructor":"sobrevive","handoff_to_human":"peça o CPF"}',
          ),
        },
      },
    };
    const { agent } = await importAgent(ctx(), imported, appDb);
    const raw = await suDb.$queryRaw<Array<{ j: string }>>`
      SELECT settings::text AS j FROM agents WHERE id = ${BigInt(agent.id)}`;
    expect(raw[0]?.j.includes("__proto__")).toBe(false);
    const stored = JSON.parse(raw[0]?.j ?? "{}") as Record<string, unknown>;
    // Everything else in both blocks is stored untouched: nothing here sanitizes, and
    // `constructor` is the control, just as prototype-ish and storable, because zod keeps it and
    // both runtime maps are null-prototype.
    const pre = stored.toolPreconditions as Record<string, unknown>;
    const gui = stored.toolGuidance as Record<string, unknown>;
    expect((pre.handoff_to_human as Record<string, unknown>).key).toBe("cpf");
    expect(gui.handoff_to_human).toBe("peça o CPF");
    // NOTE: `getOwnPropertyDescriptor`, because `gui.constructor` reads the INHERITED one: only an
    // own-key read proves it was stored.
    expect(Object.getOwnPropertyDescriptor(gui, "constructor")?.value).toBe(
      "sobrevive",
    );
  });

  // The sharp end of clipping by UTF-16 unit: an emoji straddling the cutoff leaves an unpaired
  // surrogate, which Postgres refuses in jsonb, so the whole import would fail on a note that merely
  // had an emoji at the wrong offset.
  test("an imported note clipped mid-emoji still stores (no unpaired surrogate)", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora emoji",
        settings: {
          ...exp.agent.settings,
          handoff: {
            mode: "route",
            instructions: `${"i".repeat(TOOL_INSTRUCTIONS_MAX - 1)}😀 e mais texto`,
          },
        },
      },
    };
    const { agent } = await importAgent(ctx(), imported, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const stored = (
      (row.settings as Record<string, unknown>).handoff as Record<
        string,
        unknown
      >
    ).instructions as string;
    expect(stored.length).toBe(TOOL_INSTRUCTIONS_MAX - 1);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(stored)).toBe(false);
  });

  test("round-trip import recreates the agent DISABLED with resolved refs", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const imported = { ...exp, agent: { ...exp.agent, name: "Vendedora 2" } };
    const { agent, warnings } = await importAgent(ctx(), imported, appDb);
    expect(agent.name).toBe("Vendedora 2");
    // Imported agents always land DISABLED and in TEST mode (never live by default), regardless of the
    // source agent's state.
    expect(agent.enabled).toBe(false);
    expect(agent.mode).toBe("test");
    expect(warnings).toEqual([]);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id) },
      select: { source: true, toolDefinitionId: true, knowledgeBaseIds: true },
    });
    expect(
      grants.find((g) => g.source === "HTTP")?.toolDefinitionId,
    ).not.toBeNull();
    expect(
      grants.find((g) => g.source === "RAG")?.knowledgeBaseIds.length,
    ).toBe(1);
  });

  test("missing agent credentials become pending vault entries wired to the agent", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const dst = await suDb.tenant.create({
      data: { name: "XF Dst", slug: `xf-dst-${process.pid}` },
    });
    try {
      const dstCtx: TenantContext = {
        tenantId: dst.id,
        userId: null,
        role: "TENANT_ADMIN",
      };
      const { agent, warnings } = await importAgent(dstCtx, exp, appDb);
      // NOTE: A credential absent in the target tenant is not dropped: a reference-only PENDING
      // entry is created (name + kind) and the ref stays wired, so the operator only fills the
      // secret. The warning deep-links to the vault (where the secret is filled), not the editor.
      for (const name of ["llm-key", "tts-key"]) {
        const w = warnings.find(
          (x) => x.code === "credentialPending" && x.params?.name === name,
        );
        expect(w?.target).toEqual({ kind: "vault" });
        const entry = await suDb.vaultEntry.findFirst({
          where: { tenantId: dst.id, name },
        });
        expect(entry?.status).toBe("pending");
      }
      // The model credential ref is wired to the freshly-created pending entry (not left unset).
      const row = await suDb.agent.findUnique({
        where: { id: BigInt(agent.id) },
      });
      const mc = (row?.modelConfig ?? {}) as Record<string, unknown>;
      expect(mc.credentialRef as string).toMatch(/^vault:/);
    } finally {
      for (const table of [
        "agent_tool_selections",
        "agents",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${dst.id}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${dst.id}`);
    }
  });

  test("import warns (does not crash) on a missing reference", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const broken: AgentExport = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Broken",
        tools: [{ source: "HTTP", tool: "does_not_exist", enabledTools: [] }],
      },
    };
    const { agent, warnings } = await importAgent(ctx(), broken, appDb);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpGrantNotFound" && w.params?.name === "does_not_exist",
      ),
    ).toBe(true);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id) },
    });
    expect(grants).toHaveLength(0); // the unresolved grant was skipped, agent still created
  });

  test("export includes credentials metadata with name and kind", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    expect(exp.agent.credentials).toBeDefined();
    const creds = exp.agent.credentials ?? [];
    // The agent has two credential refs: llm-key (modelConfig) and tts-key (settings.tts).
    expect(creds).toHaveLength(2);
    expect(
      creds.every(
        (c) => typeof c.name === "string" && typeof c.kind === "string",
      ),
    ).toBe(true);
    const names = creds.map((c) => c.name).sort();
    expect(names).toEqual(["llm-key", "tts-key"]);
    // Default kind is "generic".
    expect(creds.every((c) => c.kind === "generic")).toBe(true);
  });

  test("import with metadata resolves by (name, kind) even when the same name exists under a different kind", async () => {
    // Create a duplicate-name entry under a different kind in the same tenant.
    await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", kind: "bearer", secret: "y" },
    });
    const exp = await exportAgent(ctx(), agentId, appDb);
    // The export carries credentials: [{name:"llm-key",kind:"generic"}, ...].
    // Import should resolve llm-key to the "generic" entry, not the "bearer" one.
    const imported = {
      ...exp,
      agent: { ...exp.agent, name: "Vendedora Kind" },
    };
    const { agent, warnings } = await importAgent(ctx(), imported, appDb);
    expect(warnings).toEqual([]);
    expect(agent.enabled).toBe(false);
    // modelConfig.credentialRef must point to the "generic" llm-key entry, not the "bearer" one.
    const row = await suDb.agent.findUnique({
      where: { id: BigInt(agent.id) },
    });
    const mc = (row?.modelConfig ?? {}) as Record<string, unknown>;
    const resolvedRef = mc.credentialRef as string;
    expect(resolvedRef).toMatch(/^vault:/);
    const resolvedId = BigInt(resolvedRef.replace("vault:", ""));
    const entry = await suDb.vaultEntry.findUnique({
      where: { id: resolvedId },
    });
    expect(entry?.kind).toBe("generic");
    // Cleanup: remove the bearer duplicate and the imported agent to keep test isolation.
    await suDb.agent.delete({ where: { id: BigInt(agent.id) } });
    await suDb.vaultEntry.deleteMany({
      where: { tenantId, name: "llm-key", kind: "bearer" },
    });
  });

  test("import REJECTS a payload without the credentials metadata", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    // The metadata is mandatory (no legacy fallback): stripping it fails schema validation.
    const { credentials: _c, ...agentWithoutCreds } = exp.agent;
    const stripped = {
      ...exp,
      agent: { ...agentWithoutCreds, name: "Vendedora SemMeta" },
    };
    await expect(importAgent(ctx(), stripped, appDb)).rejects.toThrow(
      /invalid agent export payload/,
    );
  });

  test("import REJECTS a system prompt over the cap with the specific error", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    const oversized = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora PromptGigante",
        systemPrompt: "p".repeat(config.agent.promptMaxChars + 1),
      },
    };
    await expect(importAgent(ctx(), oversized, appDb)).rejects.toThrow(
      /system prompt is too long/,
    );
  });

  test("import with CONFLICTING metadata (same name under two kinds) warns and leaves the ref unset", async () => {
    const exp = await exportAgent(ctx(), agentId, appDb);
    // Craft an export whose metadata lists llm-key under TWO kinds: the bare-name refs in the
    // JSON cannot tell which path meant which credential, so the import must refuse to guess.
    const conflicted = {
      ...exp,
      agent: {
        ...exp.agent,
        name: "Vendedora Conflito",
        credentials: [
          ...(exp.agent.credentials ?? []),
          { name: "llm-key", kind: "bearer_token" },
        ],
      },
    };
    const { agent, warnings } = await importAgent(ctx(), conflicted, appDb);
    expect(
      warnings.some(
        (w) => w.code === "credentialAmbiguous" && w.params?.name === "llm-key",
      ),
    ).toBe(true);
    const row = await suDb.agent.findUnique({
      where: { id: BigInt(agent.id) },
    });
    const mc = (row?.modelConfig ?? {}) as Record<string, unknown>;
    expect(mc.credentialRef).toBeUndefined();
    // Cleanup.
    await suDb.agent.delete({ where: { id: BigInt(agent.id) } });
  });

  test("export REFUSES when a concrete secret leaked into the config", async () => {
    const leaky = await suDb.agent.create({
      data: {
        tenantId,
        name: "Leaky",
        systemPrompt: "x",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          apiKey: "sk-abcdef0123456789abcdef",
        },
      },
    });
    await expect(exportAgent(ctx(), leaky.id, appDb)).rejects.toThrow();
  });
});

// Phase D: export with ?components=true bundles full component defs; import creates the missing ones
// (fresh integration route token, EMPTY KB) before resolving grants, reusing same-name components.
describe.skipIf(!dbUp)("agent export/import with components", () => {
  let srcTenant = 0n;
  let dstTenant = 0n;
  let srcAgentId = 0n;

  const srcCtx = (): TenantContext => ({
    tenantId: srcTenant,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const dstCtx = (): TenantContext => ({
    tenantId: dstTenant,
    userId: null,
    role: "TENANT_ADMIN",
  });

  beforeAll(async () => {
    const s = await suDb.tenant.create({
      data: { name: "CompSrc", slug: `comp-src-${process.pid}` },
    });
    srcTenant = s.id;
    const d = await suDb.tenant.create({
      data: { name: "CompDst", slug: `comp-dst-${process.pid}` },
    });
    dstTenant = d.id;

    const key = await suDb.vaultEntry.create({
      data: { tenantId: srcTenant, name: "shop-key", secret: "x" },
      select: { id: true },
    });
    const td = await suDb.toolDefinition.create({
      data: {
        tenantId: srcTenant,
        name: "lookup_order",
        label: "Buscar pedido",
        method: "GET",
        urlTemplate: "https://api.example.com/o/{{id}}",
        allowedHosts: ["api.example.com"],
        credentialRef: `vault:${key.id}`,
        // NOTE: A lookup that answers 404 for "no such order" is the canonical expected status,
        // and exactly the sort of tool an operator moves between instances.
        expectedStatuses: [404],
        // NOTE: What this tool's response says about an appointment.
        appointment: {
          action: "book",
          idPath: "data.id",
          startPath: "data.start",
          reminderOffsetsHours: [24, 1],
          askConfirmationOnLast: true,
        },
        // NOTE: What the response looks like by the time it reaches the model.
        outputSchema: {
          mode: "template",
          template: "Pedido {{data.id}} — {{data.status}}",
        },
      },
    });
    const mcp = await suDb.mcpServerConnection.create({
      data: {
        tenantId: srcTenant,
        name: "tools-server",
        transport: "streamableHttp",
        url: "https://mcp.example.com",
      },
    });
    const integ = await suDb.integrationInstance.create({
      data: {
        tenantId: srcTenant,
        catalogType: "ASAAS",
        name: "Pagamentos",
        config: { foo: "bar" },
        inboundAuthStrategy: "STATIC_HEADER",
        inboundSecretRef: `vault:${key.id}`,
        routeTokenHash: `src-hash-${process.pid}`,
      },
    });
    const kb = await suDb.knowledgeBase.create({
      data: {
        tenantId: srcTenant,
        name: "Catálogo",
        chunkSize: 500,
        stripContactFooters: true,
      },
    });
    const bh = await suDb.businessHours.create({
      data: {
        tenantId: srcTenant,
        name: "Comercial",
        timezone: "America/Sao_Paulo",
        windows: [],
        // Date exceptions are part of the schedule, so they have to travel with it. Nothing in the
        // type system says so: the bundle carries the schedule as raw JSON, and a forgotten field
        // here would arrive at the destination as a schedule that quietly forgot its holidays.
        exceptions: [
          { date: "2026-09-07", label: "Independência", ranges: [] },
        ],
      },
    });
    const starter = documentStarter("quote", "pt-BR");
    if (!starter) throw new Error("no starter");
    const tpl = await createDocumentTemplate(
      srcCtx(),
      {
        name: "Orçamento",
        blocks: starter.blocks,
        fields: starter.fields,
        style: starter.style,
        numberPrefix: "ORC-",
        requiresApproval: true,
        approvalTtlHours: 48,
      },
      appDb,
    );
    const agent = await suDb.agent.create({
      data: {
        tenantId: srcTenant,
        name: "Comp Agent",
        systemPrompt: "x",
        businessHoursId: bh.id,
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {},
      },
    });
    srcAgentId = agent.id;
    const offTpl = await createDocumentTemplate(
      srcCtx(),
      {
        name: "Desativado",
        slug: "desativado",
        blocks: starter.blocks,
        fields: starter.fields,
        style: starter.style,
        enabled: false,
      },
      appDb,
    );
    // A code tool the agent is granted. Its body is the "wiring", the way an HTTP
    // tool's request is, and it travels in the bundle for the same reason; the grant names it by
    // NAME, like every other component.
    const codeTool = await suDb.codeToolDefinition.create({
      data: {
        tenantId: srcTenant,
        name: "validar_cpf",
        label: "Validar CPF",
        description: "Valida o dígito verificador de um CPF.",
        inputSchema: { cpf: { type: "string", description: "CPF" } },
        code: "return { valid: /^\\d{11}$/.test(input.cpf) };",
      },
    });
    await suDb.agentToolSelection.createMany({
      data: [
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "HTTP",
          toolDefinitionId: td.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "CODE",
          codeToolDefinitionId: codeTool.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "MCP",
          mcpServerConnectionId: mcp.id,
          enabledTools: ["do_thing"],
          knowledgeBaseIds: [],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "INTEGRATION",
          integrationInstanceId: integ.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "RAG",
          enabledTools: ["search_knowledge"],
          knowledgeBaseIds: [kb.id],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "DOCUMENT",
          documentTemplateId: BigInt(tpl.id),
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId: srcTenant,
          agentId: srcAgentId,
          source: "DOCUMENT",
          documentTemplateId: BigInt(offTpl.id),
          enabledTools: [],
          knowledgeBaseIds: [],
        },
      ],
    });
  });

  afterAll(async () => {
    for (const tid of [srcTenant, dstTenant]) {
      if (!tid) continue;
      for (const table of [
        "agent_tool_selections",
        "agents",
        "tool_definitions",
        "code_tool_definitions",
        "mcp_server_connections",
        "integration_instances",
        "knowledge_bases",
        "document_templates",
        "business_hours",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tid}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
  });

  test("export with components bundles full defs and leaks no secret/token", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    expect(exp.components).toBeDefined();
    const c = exp.components;
    expect(c?.httpTools.find((h) => h.name === "lookup_order")?.label).toBe(
      "Buscar pedido",
    );
    // credentialRef is a NAME, never a vault:<id>.
    expect(c?.httpTools[0]?.credentialRef).toBe("shop-key");
    expect(c?.mcpServers.find((m) => m.name === "tools-server")).toBeDefined();
    expect(c?.integrations.find((i) => i.name === "Pagamentos")).toBeDefined();
    expect(c?.knowledgeBases.find((k) => k.name === "Catálogo")).toBeDefined();
    // NOTE: The contact-footer switch changes what a search returns, so it travels.
    expect(
      c?.knowledgeBases.find((k) => k.name === "Catálogo")?.stripContactFooters,
    ).toBe(true);
    // NOTE: A DOCUMENT grant names a template by SLUG, so the template itself has to travel with
    // it, or the import has a grant pointing at a component the destination never heard of, and
    // the only thing it can do is drop the grant with a warning.
    expect(
      c?.documentTemplates?.find((tpl) => tpl.slug === "orcamento")?.blocks
        ?.length,
    ).toBeGreaterThan(0);
    // A template the operator turned OFF is off for a reason: omitted from the bundle, the import
    // recreates it with the column default and the destination agent can issue a document the
    // source instance had deliberately made unavailable.
    expect(
      c?.documentTemplates?.find((tpl) => tpl.slug === "desativado")?.enabled,
    ).toBe(false);
    // Business hours are bundled so the import can recreate them.
    expect(c?.businessHours?.some((h) => h.name === "Comercial")).toBe(true);
    expect(
      c?.businessHours?.find((h) => h.name === "Comercial")?.exceptions,
    ).toEqual([{ date: "2026-09-07", label: "Independência", ranges: [] }]);
    const json = JSON.stringify(exp);
    // No inbound secret / route token hash / vault id ever travels.
    expect(json).not.toContain("vault:");
    expect(json).not.toContain("src-hash");
    expect(json).not.toContain("inboundSecretRef");
    expect(json).not.toContain("routeTokenHash");
    // NOTE: meta block present.
    expect(exp.meta?.appVersion).toBeDefined();
  });

  // A template's prose is TENANT CONTENT, like a knowledge-base document's text. The scanner cannot
  // tell an operator writing "api_key=abcdef" into a quote's terms from a leaked credential, and
  // refusing there would make that operator's own agent unexportable, the guard blocking the thing
  // it exists to protect.
  test("exports a template whose prose looks like a secret", async () => {
    const starter = documentStarter("quote", "pt-BR");
    if (!starter) throw new Error("no starter");
    const tpl = await createDocumentTemplate(
      srcCtx(),
      {
        name: "Termos técnicos",
        slug: "termos_tecnicos",
        blocks: [
          {
            id: "t",
            type: "text",
            text: "Configure o webhook com api_key=abcdef0123456789abcdef e avise o time.",
          },
        ],
        // A field's DESCRIPTION is prose for the same reason: it is what the operator writes to tell
        // the model what belongs in the field, and an example is exactly where a credential-shaped
        // string appears. Its `name` and `type` are the tool contract and stay scanned.
        fields: [
          {
            name: "chave",
            label: "Chave",
            type: "text",
            description:
              "a chave do cliente, ex: api_key=abcdef0123456789abcdef",
          },
        ],
        style: starter.style,
      },
      appDb,
    );
    const agent = await suDb.agent.findUnique({ where: { id: srcAgentId } });
    if (!agent) throw new Error("no agent");
    await suDb.agentToolSelection.create({
      data: {
        tenantId: srcTenant,
        agentId: srcAgentId,
        source: "DOCUMENT",
        documentTemplateId: BigInt(tpl.id),
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    try {
      const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
        includeComponents: true,
      });
      const exported = exp.components?.documentTemplates?.find(
        (t) => t.slug === "termos_tecnicos",
      );
      // …and the prose is still THERE, in both halves: blanking happens on the scan clone, not on
      // the bundle a destination has to be able to import.
      expect(JSON.stringify(exported?.blocks)).toContain("api_key=");
      expect(JSON.stringify(exported?.fields)).toContain("api_key=");
    } finally {
      await suDb.$executeRawUnsafe(
        `DELETE FROM agent_tool_selections WHERE document_template_id = ${BigInt(tpl.id)}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM document_templates WHERE id = ${BigInt(tpl.id)}`,
      );
    }
  });

  // The import writes STRAIGHT to the DB, so every field it copies (here `outputSchema` and
  // `method`) has to pass through the reader the runtime uses. A hand-edited bundle is the only way
  // to reach them, so no other test would catch a gap.
  test("a hand-edited bundle cannot plant a template the runtime would ignore", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const broken = JSON.parse(JSON.stringify(exp)) as AgentExport;
    const name = `edited_template_${process.pid}`;
    const tool = broken.components?.httpTools?.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = name;
    // Declared, and unusable: `{{data. status}}` is not a path, so the write schema refuses it.
    tool.outputSchema = {
      mode: "template",
      template: "Pedido {{data. status}}",
    };
    if (broken.agent.tools) {
      for (const g of broken.agent.tools) {
        if (g && "tool" in g && g.tool === "lookup_order") g.tool = name;
      }
    }
    broken.agent.name = `Edited template ${process.pid}`;
    const { agent } = await importAgent(dstCtx(), broken, appDb);
    const td = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name },
    });
    // NOTE: DROPPED rather than stored: parked in the column it would read as "no template" at
    // runtime and as a legacy JSON Schema in the editor, with nothing saying why the projection
    // stopped. The import cannot refuse the way the service does: a bundle is handed over whole.
    expect(td?.outputSchema).toEqual({});
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM tool_definitions WHERE tenant_id = ${dstTenant} AND name = '${name}'`,
    );
  });

  test("a hand-edited bundle cannot plant an HTTP method the platform does not send", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const broken = JSON.parse(JSON.stringify(exp)) as AgentExport;
    const name = `edited_method_${process.pid}`;
    const tool = broken.components?.httpTools?.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = name;
    tool.method = "PURGE";
    if (broken.agent.tools) {
      for (const g of broken.agent.tools) {
        if (g && "tool" in g && g.tool === "lookup_order") g.tool = name;
      }
    }
    broken.agent.name = `Edited method ${process.pid}`;
    const { agent, warnings } = await importAgent(dstCtx(), broken, appDb);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolMethodUnsupported" &&
          w.params?.method === "PURGE",
      ),
    ).toBe(true);
    // Skipped, not coerced: falling back to GET would change what the tool does, which is the
    // difference from the body shape two lines above it in the importer.
    expect(
      await suDb.toolDefinition.count({
        where: { tenantId: dstTenant, name },
      }),
    ).toBe(0);
    // And a lowercase method is the SAME request, so it imports.
    const lower = JSON.parse(JSON.stringify(broken)) as AgentExport;
    const lowerName = `edited_lower_${process.pid}`;
    const lt = lower.components?.httpTools?.find((h) => h.name === name);
    if (!lt) throw new Error("bundle missing the edited tool");
    lt.name = lowerName;
    lt.method = "get";
    if (lower.agent.tools) {
      for (const g of lower.agent.tools) {
        if (g && "tool" in g && g.tool === name) g.tool = lowerName;
      }
    }
    lower.agent.name = `Edited lower ${process.pid}`;
    const second = await importAgent(dstCtx(), lower, appDb);
    expect(
      (
        await suDb.toolDefinition.findFirst({
          where: { tenantId: dstTenant, name: lowerName },
        })
      )?.method,
    ).toBe("GET");
    for (const id of [agent.id, second.agent.id]) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(id)}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM agents WHERE id = ${BigInt(id)}`,
      );
    }
    await suDb.$executeRawUnsafe(
      `DELETE FROM tool_definitions WHERE tenant_id = ${dstTenant} AND name = '${lowerName}'`,
    );
  });

  test("import into a fresh tenant creates the missing components (fresh token, empty KB) then grants", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const { agent, warnings } = await importAgent(dstCtx(), exp, appDb);
    // Components created on the destination tenant.
    const td = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "lookup_order" },
    });
    expect(td?.label).toBe("Buscar pedido");
    // NOTE: A declaration dropped in transfer makes the destination resume alerting on a status
    // the operator had already ruled a result, with nothing to point at.
    expect(td?.expectedStatuses).toEqual([404]);
    // NOTE: Same for the appointment declaration: a bundle that drops it re-imports a tool that
    // books appointments the destination never hears about (no follow-up pause, no reminder,
    // nothing in the prompt, and nothing saying why).
    expect(td?.appointment).toEqual({
      action: "book",
      // The provider travels with it too: it is half the appointment identity, so a bundle that
      // drops it re-imports a tool whose bookings collide with another system's ids.
      provider: "declared",
      idPath: "data.id",
      startPath: "data.start",
      reminderOffsetsHours: [24, 1],
      askConfirmationOnLast: true,
    });
    // NOTE: Same for the response template: a bundle that drops it re-imports a tool that hands
    // the model the first 4000 characters of a response instead of the fields the operator picked,
    // and nothing anywhere says the projection stopped.
    expect(td?.outputSchema).toEqual({
      mode: "template",
      template: "Pedido {{data.id}} — {{data.status}}",
    });
    // credential absent on the destination ⇒ re-created as a PENDING entry with the ref kept wired
    // (the operator only fills the secret), not dropped.
    expect(td?.credentialRef).toMatch(/^vault:/);
    const shopKey = await suDb.vaultEntry.findFirst({
      where: { tenantId: dstTenant, name: "shop-key" },
    });
    expect(shopKey?.status).toBe("pending");
    const mcp = await suDb.mcpServerConnection.findFirst({
      where: { tenantId: dstTenant, name: "tools-server" },
    });
    expect(mcp).not.toBeNull();
    const integ = await suDb.integrationInstance.findFirst({
      where: { tenantId: dstTenant, catalogType: "ASAAS", name: "Pagamentos" },
    });
    expect(integ).not.toBeNull();
    // Fresh route token (not the source's) + inbound auth reset.
    expect(integ?.routeTokenHash).not.toBe(`src-hash-${process.pid}`);
    expect(integ?.inboundSecretRef).toBeNull();
    expect(integ?.inboundAuthStrategy).toBe("NONE");
    const kb = await suDb.knowledgeBase.findFirst({
      where: { tenantId: dstTenant, name: "Catálogo" },
    });
    expect(kb?.chunkSize).toBe(500);
    expect(kb?.stripContactFooters).toBe(true);
    // NOTE: KB created empty (no bundled documents). Creation is SILENT (only a reuse warns), so no
    // kbCreatedEmpty warning fires; the empty base just exists.
    expect(warnings.some((w) => (w.code as string) === "kbCreatedEmpty")).toBe(
      false,
    );
    const kbDocCount = await suDb.knowledgeDocument.count({
      where: { tenantId: dstTenant, knowledgeBaseId: kb?.id },
    });
    expect(kbDocCount).toBe(0);
    // Business hours were recreated on the destination and linked to the agent, also silently.
    const bh = await suDb.businessHours.findFirst({
      where: { tenantId: dstTenant, name: "Comercial" },
    });
    expect(bh).not.toBeNull();
    expect(bh?.exceptions).toEqual([
      { date: "2026-09-07", label: "Independência", ranges: [] },
    ]);
    const agentRow = await suDb.agent.findUnique({
      where: { id: BigInt(agent.id) },
      select: { businessHoursId: true },
    });
    expect(agentRow?.businessHoursId).not.toBeNull();
    expect(warnings.some((w) => (w.code as string) === "hoursCreated")).toBe(
      false,
    );
    // Grants resolved to the just-created components.
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id) },
      select: { source: true },
    });
    expect(grants.map((g) => g.source).sort()).toEqual([
      "CODE",
      "DOCUMENT",
      "DOCUMENT",
      "HTTP",
      "INTEGRATION",
      "MCP",
      "RAG",
    ]);
    // The template itself was recreated on the destination, and the grant points at THAT row:
    // a DOCUMENT grant carrying the source tenant's id would reach across the fence or resolve to
    // nothing at all.
    const dstTemplate = await suDb.documentTemplate.findFirst({
      where: { tenantId: dstTenant, slug: "orcamento" },
      select: {
        id: true,
        numberPrefix: true,
        requiresApproval: true,
        approvalTtlHours: true,
      },
    });
    expect(dstTemplate?.numberPrefix).toBe("ORC-");
    // A template that asks for approval asks it at the destination too.
    expect(dstTemplate?.requiresApproval).toBe(true);
    expect(dstTemplate?.approvalTtlHours).toBe(48);
    // …and the disabled one arrives disabled.
    const dstOff = await suDb.documentTemplate.findFirst({
      where: { tenantId: dstTenant, slug: "desativado" },
      select: { enabled: true },
    });
    expect(dstOff?.enabled).toBe(false);
    const docGrant = await suDb.agentToolSelection.findFirst({
      where: { agentId: BigInt(agent.id), source: "DOCUMENT" },
      select: { documentTemplateId: true },
    });
    expect(docGrant?.documentTemplateId).toBe(dstTemplate?.id as bigint);
  });

  // A bundle is user-supplied, and a template's slug becomes a TOOL NAME. One reading `image`
  // produces `send_image`, which the assembly then drops as a duplicate of the built-in: the
  // operator would see a granted template whose tool never shows up, with nothing saying why. The
  // import applies the same slug gate a hand-written template passes.
  test("refuses an imported template whose slug would collide with a built-in", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tpl = tampered.components?.documentTemplates?.find(
      (t) => t.slug === "orcamento",
    );
    if (!tpl) throw new Error("bundle missing the document template");
    tpl.slug = "image";
    const { agent, warnings } = await importAgent(dstCtx(), tampered, appDb);
    expect(warnings.some((w) => w.code === "documentTemplateInvalid")).toBe(
      true,
    );
    expect(
      await suDb.documentTemplate.count({
        where: { tenantId: dstTenant, slug: "image" },
      }),
    ).toBe(0);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
  });

  // A bundle is hand-editable and this import writes to the table directly, so every rule the normal
  // write applies has to be applied here too. The description is the one that bites: it is appended
  // verbatim to the agent's tool description on every turn of the DESTINATION.
  test("refuses an imported template whose metadata breaks the write's own rules", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tpl = tampered.components?.documentTemplates?.find(
      (t) => t.slug === "orcamento",
    );
    if (!tpl) throw new Error("bundle missing the document template");
    tpl.slug = "orcamento_importado";
    tpl.description = "x".repeat(2_001);
    const { agent, warnings } = await importAgent(dstCtx(), tampered, appDb);
    expect(warnings.some((w) => w.code === "documentTemplateInvalid")).toBe(
      true,
    );
    expect(
      await suDb.documentTemplate.count({
        where: { tenantId: dstTenant, slug: "orcamento_importado" },
      }),
    ).toBe(0);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
  });

  // The gate and the WRITE have to agree on what the value is. `templateNameSchema` trims before it
  // measures, so a name padded with whitespace passes a check the raw string would fail; writing the
  // raw string would let a hand-edited bundle plant a huge tool title, carried by every granted agent
  // on every turn, past a bound that had just approved it.
  test("stores the name the metadata gate approved, not the raw one", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tpl = tampered.components?.documentTemplates?.find(
      (t) => t.slug === "orcamento",
    );
    if (!tpl) throw new Error("bundle missing the document template");
    tpl.slug = "orcamento_espacado";
    // Under the 120-character bound once trimmed, far past it as written. The name is also distinct
    // from every template this destination holds: names are unique per tenant, so reusing "Orçamento"
    // here would be testing that constraint instead of the trim.
    tpl.name = `${" ".repeat(500)}Orçamento espaçado${" ".repeat(500)}`;
    const { agent, warnings } = await importAgent(dstCtx(), tampered, appDb);
    expect(warnings.some((w) => w.code === "documentTemplateInvalid")).toBe(
      false,
    );
    const row = await suDb.documentTemplate.findFirst({
      where: { tenantId: dstTenant, slug: "orcamento_espacado" },
      select: { name: true },
    });
    expect(row?.name).toBe("Orçamento espaçado");
    await suDb.$executeRawUnsafe(
      `DELETE FROM document_templates WHERE tenant_id = ${dstTenant} AND slug = 'orcamento_espacado'`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
  });

  // Names are unique per tenant, so a bundle can arrive with a free slug and a name this account
  // already uses. That has to be a WARNING: reaching the unique index would come back as a driver
  // error, which fails the whole import over one component.
  test("warns instead of failing when the bundle's template name is taken here", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tpl = tampered.components?.documentTemplates?.find(
      (t) => t.slug === "orcamento",
    );
    if (!tpl) throw new Error("bundle missing the document template");
    const taken = await suDb.documentTemplate.findFirst({
      where: { tenantId: dstTenant },
      select: { name: true },
    });
    if (!taken) throw new Error("destination has no template to collide with");
    tpl.slug = "orcamento_outro_slug";
    tpl.name = taken.name;
    const { agent, warnings } = await importAgent(dstCtx(), tampered, appDb);
    expect(warnings.some((w) => w.code === "documentTemplateNameTaken")).toBe(
      true,
    );
    // Nothing was written under the free slug, and the import still produced an agent.
    const row = await suDb.documentTemplate.findFirst({
      where: { tenantId: dstTenant, slug: "orcamento_outro_slug" },
      select: { id: true },
    });
    expect(row).toBeNull();
    expect(agent.id).toBeTruthy();
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
  });

  // The whole import runs in ONE transaction, so a writer that commits between the pre-check's "free"
  // and the insert makes the P2002 abort it, and the operator loses the entire import (agent, tools,
  // knowledge bases) to a race. A `catch` around the insert cannot fix that, because the transaction
  // is already dead when it runs; only NOT RAISING works (`ON CONFLICT DO NOTHING`). The race is
  // produced, not waited for: the interceptor commits the colliding row on the SUPERUSER connection
  // (another transaction) at the moment the pre-check answers.
  test("survives a writer that takes the name between the check and the insert", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tpl = tampered.components?.documentTemplates?.find(
      (t) => t.slug === "orcamento",
    );
    if (!tpl) throw new Error("bundle missing the document template");
    tpl.slug = `corrida_${process.pid}`;
    tpl.name = `Corrida ${process.pid}`;

    let raced = false;
    const racing = appDb.$extends({
      query: {
        documentTemplate: {
          async findFirst({ args, query }) {
            const answer = await query(args);
            // Fired on the NAME pre-check specifically: firing on the SLUG one lets the name
            // check that runs next find the row and take the ordinary warning path, a race test that
            // never reaches the race and passes against unfixed code.
            const asksByName =
              (args as { where?: { name?: unknown } }).where?.name !==
              undefined;
            if (!raced && asksByName && answer === null) {
              raced = true;
              await suDb.documentTemplate.create({
                data: {
                  tenantId: dstTenant,
                  name: tpl.name,
                  slug: `outro_${process.pid}`,
                  blocks: [],
                  fields: [],
                  style: {},
                },
              });
            }
            return answer;
          },
        },
      },
    });

    const { agent, warnings } = await importAgent(
      dstCtx(),
      tampered,
      racing as unknown as typeof appDb,
    );
    // The rendezvous actually happened. Without this the test passes just as well when the
    // interceptor never fired and no race was ever created.
    expect(raced).toBe(true);
    // The import completed, which is the whole point: an agent came back.
    expect(agent.id).toBeTruthy();
    expect(warnings.some((w) => w.code === "documentTemplateNameTaken")).toBe(
      true,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
    await suDb.documentTemplate.deleteMany({
      where: { tenantId: dstTenant, name: tpl.name },
    });
  });

  // Same race, three more call sites. Each loop below pre-checks a DIFFERENT unique index, so
  // `ON CONFLICT DO NOTHING` has to be reached through each loop's own data; a lost race costs the
  // whole IMPORT, as above. The component gets a name unique to this run: the fresh-tenant import
  // test above left `lookup_order`, `tools-server` and `Pagamentos` on the destination, so a
  // pre-check against those answers "taken" and the race never happens. The grant still names the
  // fixture, which is why the import warns `httpGrantNotFound` here and nothing asserts on it.
  test("survives a writer that takes the HTTP tool name between the check and the insert", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const tool = tampered.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing the http tool");
    tool.name = `corrida_http_${process.pid}`;
    // A body shape this version does not execute, so the loop has something to say about it. The
    // assertion below is that it says nothing: the warning describes a row that was never written.
    tool.body = { contact: { email: "{{email}}" } };

    let raced = false;
    const racing = appDb.$extends({
      query: {
        toolDefinition: {
          // NOTE: Hooked on the INSERT, the far side of the window: the pre-check has already
          // answered "free", so taking the name here is exactly the writer that commits in between.
          // The pre-check reads every name and compares the model-facing spelling, so it has no
          // per-name query to hook.
          async createMany({ args, query }) {
            const rows = (args as { data?: unknown }).data;
            const first = (Array.isArray(rows) ? rows[0] : rows) as
              | { name?: unknown }
              | undefined;
            if (!raced && first?.name === tool.name) {
              raced = true;
              await suDb.toolDefinition.create({
                data: {
                  tenantId: dstTenant,
                  name: tool.name,
                  label: "Tomado por outro",
                  method: "GET",
                  urlTemplate: "https://api.example.com/x",
                  allowedHosts: ["api.example.com"],
                },
              });
            }
            return query(args);
          },
        },
      },
    });

    const { agent, warnings } = await importAgent(
      dstCtx(),
      tampered,
      racing as unknown as typeof appDb,
    );
    // The rendezvous actually happened. Without this the test passes just as well when the
    // interceptor never fired and no race was ever created.
    expect(raced).toBe(true);
    expect(agent.id).toBeTruthy();
    expect(warnings.some((w) => w.code === "httpToolReused")).toBe(true);
    // The reuse the pre-check reports says nothing about the body, and neither does the reuse the
    // insert reports: the tool that survived is the one already there, with its own body.
    expect(warnings.some((w) => w.code === "httpToolBodyIgnored")).toBe(false);
    // The statements AFTER the losing insert still ran. The grants are written at the very
    // end of the same transaction, so a count here is the proof that it was never aborted.
    const grants = await suDb.agentToolSelection.count({
      where: { agentId: BigInt(agent.id) },
    });
    expect(grants).toBeGreaterThan(0);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
    await suDb.toolDefinition.deleteMany({
      where: { tenantId: dstTenant, name: tool.name },
    });
  });

  test("survives a writer that takes the MCP connection name between the check and the insert", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const conn = tampered.components?.mcpServers.find(
      (m) => m.name === "tools-server",
    );
    if (!conn) throw new Error("bundle missing the mcp connection");
    conn.name = `corrida_mcp_${process.pid}`;

    let raced = false;
    const racing = appDb.$extends({
      query: {
        mcpServerConnection: {
          async findFirst({ args, query }) {
            const answer = await query(args);
            const asksForIt =
              (args as { where?: { name?: unknown } }).where?.name ===
              conn.name;
            if (!raced && asksForIt && answer === null) {
              raced = true;
              await suDb.mcpServerConnection.create({
                data: {
                  tenantId: dstTenant,
                  name: conn.name,
                  transport: "streamableHttp",
                  url: "https://outro.example.com",
                },
              });
            }
            return answer;
          },
        },
      },
    });

    const { agent, warnings } = await importAgent(
      dstCtx(),
      tampered,
      racing as unknown as typeof appDb,
    );
    expect(raced).toBe(true);
    expect(agent.id).toBeTruthy();
    expect(warnings.some((w) => w.code === "mcpReused")).toBe(true);
    const grants = await suDb.agentToolSelection.count({
      where: { agentId: BigInt(agent.id) },
    });
    expect(grants).toBeGreaterThan(0);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
    await suDb.mcpServerConnection.deleteMany({
      where: { tenantId: dstTenant, name: conn.name },
    });
  });

  test("survives a writer that takes the integration name between the check and the insert", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp);
    const integ = tampered.components?.integrations.find(
      (i) => i.name === "Pagamentos",
    );
    if (!integ) throw new Error("bundle missing the integration");
    integ.name = `Corrida ${process.pid}`;
    // A schedule reference this destination cannot resolve, for the same reason as the body above:
    // it belongs to the config THIS iteration built, and that config is discarded on a reuse.
    integ.config = { businessHoursId: `Agenda ausente ${process.pid}` };

    let raced = false;
    const racing = appDb.$extends({
      query: {
        integrationInstance: {
          async findFirst({ args, query }) {
            const answer = await query(args);
            const asksForIt =
              (args as { where?: { name?: unknown } }).where?.name ===
              integ.name;
            if (!raced && asksForIt && answer === null) {
              raced = true;
              await suDb.integrationInstance.create({
                data: {
                  tenantId: dstTenant,
                  catalogType: integ.catalogType,
                  name: integ.name,
                  config: {},
                  routeTokenHash: `corrida-hash-${process.pid}`,
                },
              });
            }
            return answer;
          },
        },
      },
    });

    const { agent, warnings } = await importAgent(
      dstCtx(),
      tampered,
      racing as unknown as typeof appDb,
    );
    expect(raced).toBe(true);
    expect(agent.id).toBeTruthy();
    expect(warnings.some((w) => w.code === "integrationReused")).toBe(true);
    expect(warnings.some((w) => w.code === "hoursNotFound")).toBe(false);
    const grants = await suDb.agentToolSelection.count({
      where: { agentId: BigInt(agent.id) },
    });
    expect(grants).toBeGreaterThan(0);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
    await suDb.integrationInstance.deleteMany({
      where: { tenantId: dstTenant, name: integ.name },
    });
  });

  // A discriminated union refuses the WHOLE array on one unknown arm, so a grant of a source a newer
  // release added would make an otherwise importable agent unimportable, and say nothing about
  // which part was the problem. Dropped with a count instead.
  test("skips a grant whose source this build does not know", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp) as unknown as {
      agent: { tools: unknown[] };
    };
    tampered.agent.tools.push({ source: "HOLOGRAM", projector: "x" });
    const { agent, warnings } = await importAgent(
      dstCtx(),
      tampered as never,
      appDb,
    );
    const skipped = warnings.find(
      (w) => w.code === "unknownGrantSourceSkipped",
    );
    // NOTE: BOTH names, and the pair is the assertion. `count` is what the console pluralizes on;
    // `n` is what an editor from the previous release still reads, and dropping it mid-overlap
    // would render a literal "{{n}}" there (docs/deploy.md).
    expect(skipped?.params).toEqual({ count: 1, n: 1 });
    // …and everything else still arrived.
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id) },
      select: { source: true },
    });
    expect(grants.length).toBeGreaterThan(3);
    await suDb.$executeRawUnsafe(
      `DELETE FROM agent_tool_selections WHERE agent_id = ${BigInt(agent.id)}`,
    );
    await suDb.$executeRawUnsafe(
      `DELETE FROM agents WHERE id = ${BigInt(agent.id)}`,
    );
  });

  // The other side of the tolerant fallback: a grant from a source we DO know, missing its required
  // field, is a broken bundle, not a newer version's doing. Swallowing it would drop the grant in
  // silence and blame the wrong thing.
  test("refuses a malformed grant from a source it knows", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const tampered = structuredClone(exp) as unknown as {
      agent: { tools: unknown[] };
    };
    tampered.agent.tools.push({ source: "DOCUMENT" });
    await expect(
      importAgent(dstCtx(), tampered as never, appDb),
    ).rejects.toThrow();
  });

  test("import canonicalizes legacy authoring shapes (JSON-Schema inputSchema, single-brace {var})", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    // Simulate a bundle exported from a pre-normalization instance: rename the tool so the
    // import creates it fresh, and regress its shapes to the legacy authoring forms.
    const legacy = structuredClone(exp);
    const tool = legacy.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "legacy_lookup";
    tool.urlTemplate = "https://shop.example.com/orders/{order_id}";
    tool.inputSchema = {
      required: ["order_id"],
      properties: { order_id: { type: "string" } },
    };
    const grant = legacy.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "legacy_lookup";
    await importAgent(dstCtx(), legacy, appDb);
    const row = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "legacy_lookup" },
    });
    expect(row?.urlTemplate).toBe(
      "https://shop.example.com/orders/{{order_id}}",
    );
    expect(row?.inputSchema).toEqual({
      order_id: { type: "string", required: true },
    });
  });

  test("a bundle this build produces still carries riskTier, for an older importer (issues #137, #149)", async () => {
    // Why the KEY outlives the column: an instance one release behind parses OUR bundle with
    // a schema where `riskTier` is REQUIRED, so dropping it would make every bundle this build
    // writes unimportable there. The value is a constant because the schema `@ignore`s the column
    // (this build never names it in SQL, so the next release can drop it). The literal below stands
    // in for that older required-field check.
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const previousReleaseShape = z.object({ riskTier: z.string() });
    for (const tool of exp.components?.httpTools ?? []) {
      expect(previousReleaseShape.safeParse(tool).success).toBe(true);
    }
  });

  test("re-import reuses same-name components (never overwrites) and warns", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const before = await suDb.toolDefinition.count({
      where: { tenantId: dstTenant, name: "lookup_order" },
    });
    const { warnings } = await importAgent(dstCtx(), exp, appDb);
    const after = await suDb.toolDefinition.count({
      where: { tenantId: dstTenant, name: "lookup_order" },
    });
    expect(after).toBe(before); // not duplicated
    expect(
      warnings.some(
        (w) => w.code === "httpToolReused" && w.params?.name === "lookup_order",
      ),
    ).toBe(true);
  });

  // THE ORDER OF THE TWO MOVES, and it is a defect in one pass rather than two. A bundle can carry a
  // custom tool named `set_labels` AND the native under its old name, each with its own rule. Moved
  // in one pass, the native's rule finds the key already taken and is discarded, while the custom
  // tool's rule stays on a key that now names the NATIVE: the operator's guard lands on a different
  // tool and the custom tool is left open. The custom rename has to settle first.
  test("a bundle carrying BOTH a custom set_labels and the old native keeps each rule on its own tool", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "set_labels";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "set_labels";
    bundle.agent.name = "Vendedora dos dois";
    (bundle.agent.settings as Record<string, unknown>).toolPreconditions = {
      set_labels: { kind: "attribute", scope: "contact", key: "da_custom" },
      assign_label: { kind: "attribute", scope: "contact", key: "do_nativo" },
    };
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const conds =
      (row.settings as Record<string, Record<string, { key?: string }>>)
        .toolPreconditions ?? {};
    // The custom tool was stored as `set_labels_2`; its rule went with it, and the native's rule
    // took the key the custom tool vacated. Neither was dropped, and neither guards the other.
    expect(conds.set_labels_2?.key).toBe("da_custom");
    expect(conds.set_labels?.key).toBe("do_nativo");
    expect(conds.assign_label).toBeUndefined();
    // The tenant is shared with the tests below, and the row this import created would make the
    // next walk for a free `set_labels_N` land on `_3`. Cleaning up keeps each case's expected
    // name a property of that case rather than of the order the file happens to run in.
    await suDb.toolDefinition.deleteMany({
      where: { tenantId: dstTenant, name: "set_labels_2" },
    });
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A BUNDLE IS A FILE, so it can arrive carrying a key the write boundary now refuses. Refusing the
  // import would block a restore over a key that governs nothing and that the operator cannot edit
  // out of a bundle; it is dropped instead. Same boundary as the rename above, opposite verdict,
  // because there the old key's value still governs something.
  test("a bundle carrying the retired taxonomy imports, without it", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada do backup antigo";
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.labels = {
      groups: [{ name: "assunto", values: ["a", "b"], exclusive: true }],
      noteOnChange: true,
    };
    settings.monitoring = {
      window: { messages: 20 },
      labelGroups: [],
      noteOnChange: true,
    };
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const stored = row.settings as Record<string, unknown>;
    expect(stored.labels).toBeUndefined();
    // The rest of the monitoring block survives: what is retired is the taxonomy, not the mode.
    expect(
      (stored.monitoring as Record<string, unknown> | undefined)?.labelGroups,
    ).toBeUndefined();
    expect(
      (stored.monitoring as Record<string, unknown> | undefined)?.noteOnChange,
    ).toBeUndefined();
    expect(
      (stored.monitoring as Record<string, Record<string, number>> | undefined)
        ?.window?.messages,
    ).toBe(20);
    // And the agent it produced saves again, which is the whole point of dropping instead of storing.
    expect(() => assertSettingsRetiredLabelKeys(stored)).not.toThrow();
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A bundle exported before the decisions engine's simulation mode was removed carries
  // `monitoring.decisions.apply`, which the write boundary now refuses by name. The import drops it,
  // like the retired taxonomy above, and the agent it produces saves again.
  test("a bundle carrying the removed decisions apply imports, without it", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Exportada com ensaio";
    const decisions = {
      provider: "openai",
      questions: [{ name: "q", type: "yes_no", instructions: "q" }],
      rules: [],
    };
    (bundle.agent.settings as Record<string, unknown>).monitoring = {
      engine: "decisions",
      decisions: { ...decisions, apply: "shadow" },
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    // Dropped quietly: a field that no longer exists is not a value the operator has to re-enter.
    expect(JSON.stringify(warnings)).not.toContain("apply");
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const stored = row.settings as Record<string, Record<string, unknown>>;
    expect(stored.monitoring?.decisions).toEqual(decisions);
    expect(() => assertSettingsRemovedFields(stored)).not.toThrow();
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A BUNDLE CARRIES THE TAXONOMY TOO, and dropping it here would mean a RESTORE loses exactly what
  // an UPGRADE keeps. The sentence is the migration's, word for word:
  // tests/prisma/drop-retired-label-settings-migration.test.ts asserts the same text for the same
  // input, which is the only thing keeping a SQL renderer and a TS one from drifting apart.
  test("a bundle's configured taxonomy becomes the tool's guidance, not nothing", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com taxonomia";
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.monitoring = {
      window: { messages: 25 },
      labelGroups: [
        {
          name: "assunto",
          values: ["cancelamento", "compra"],
          exclusive: true,
        },
        { name: "sinal", values: ["urgente"] },
        { name: "extra", values: ["vip"], exclusive: false },
        { name: "solto", values: ["x"], exclusive: "custom" },
      ],
    };
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const stored = row.settings as Record<string, Record<string, string>>;
    expect(stored.toolGuidance?.set_labels).toBe(
      "Migrado da taxonomia anterior. Grupos de etiquetas desta conta: assunto (escolha no máximo uma): cancelamento, compra. sinal (escolha no máximo uma): urgente. extra (pode usar mais de uma): vip. solto (escolha no máximo uma): x.",
    );
    // And the key it came from still goes, which is the whole point of the boundary.
    expect(
      (stored.monitoring as unknown as Record<string, unknown>).labelGroups,
    ).toBeUndefined();
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  test("a restored classifier gets the label tool its guidance names", async () => {
    // The retired classifier applied labels itself and consulted no allowlist, so a bundle
    // can carry an explicit NATIVE grant with no label tool in it and still have classified.
    // Restoring it with the migrated sentence and without the tool leaves an agent that spends a
    // model call per burst and classifies nothing. Step 1c of the migration repairs the rows that
    // exist when it runs; a bundle is a file.
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Classificadora restaurada";
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.monitoring = {
      window: { messages: 25 },
      labelGroups: [
        { name: "assunto", values: ["cancelamento"], exclusive: true },
      ],
    };
    bundle.agent.tools = [
      {
        source: "NATIVE",
        enabledTools: ["private_note", "resolve_conversation"],
      },
    ] as never;
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agentToolSelection.findFirstOrThrow({
      where: { agentId: BigInt(agent.id), source: "NATIVE" },
      select: { enabledTools: true },
    });
    expect([...row.enabledTools].sort()).toEqual([
      "private_note",
      "resolve_conversation",
      "set_labels",
    ]);
    await suDb.agentToolSelection.deleteMany({
      where: { agentId: BigInt(agent.id) },
    });
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  test("a bundle with NO taxonomy keeps the allowlist the operator exported", async () => {
    // The control, and the reason the repair is conditional: adding the tool to an agent that never
    // classified would grant a capability nobody chose.
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Sem taxonomia";
    bundle.agent.tools = [
      {
        source: "NATIVE",
        enabledTools: ["private_note", "resolve_conversation"],
      },
    ] as never;
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agentToolSelection.findFirstOrThrow({
      where: { agentId: BigInt(agent.id), source: "NATIVE" },
      select: { enabledTools: true },
    });
    expect([...row.enabledTools].sort()).toEqual([
      "private_note",
      "resolve_conversation",
    ]);
    await suDb.agentToolSelection.deleteMany({
      where: { agentId: BigInt(agent.id) },
    });
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  test("a bundle whose operator already wrote the note keeps THEIR words", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com nota propria";
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.monitoring = {
      labelGroups: [{ name: "assunto", values: ["a"] }],
    };
    settings.toolGuidance = {
      ...((settings.toolGuidance as Record<string, unknown>) ?? {}),
      set_labels: "a minha própria orientação",
    };
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    expect(
      (row.settings as Record<string, Record<string, string>>).toolGuidance
        ?.set_labels,
    ).toBe("a minha própria orientação");
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A BUNDLE OVER THE PROTECTED-LABEL CEILING IS CLAMPED, not refused and not stored whole: the
  // reader stops AT the ceiling, so a longer stored list would show the operator guards that guard
  // nothing, and the agent it produced would fail its own first save.
  test("a bundle with more guards than the ceiling imports clamped, and says so", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com guardas demais";
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.setLabels = {
      protected: Array.from({ length: 57 }, (_, i) => `guarda-${i}`),
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const stored = (row.settings as Record<string, Record<string, string[]>>)
      .setLabels?.protected;
    expect(stored?.length).toBe(PROTECTED_LABELS_MAX);
    // NOTE: The list kept is the FRONT of the bundle's, the same one the reader would have
    // honoured, so what the console shows and what the tool guards are the same set.
    expect(stored?.[0]).toBe("guarda-0");
    expect(stored?.at(-1)).toBe(`guarda-${PROTECTED_LABELS_MAX - 1}`);
    // And the operator is told, with the count of guards that are gone.
    const w = warnings.find((x) => x.code === "protectedLabelsClipped");
    expect(w?.params).toEqual({ count: 7, max: PROTECTED_LABELS_MAX });
    // The agent it produced saves again, which is the point of clamping instead of storing whole.
    expect(() =>
      assertSettingsProtectedLabels(row.settings, undefined),
    ).not.toThrow();
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // The allowed list is clamped by the same rule, and says so under its own code.
  test("a bundle with more allowed labels than the ceiling imports clamped, and says so", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com taxonomia demais";
    (bundle.agent.settings as Record<string, unknown>).setLabels = {
      allowed: Array.from({ length: 60 }, (_, i) => `t${i}`),
      outsideAllowed: "accept",
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const block = (row.settings as Record<string, Record<string, unknown>>)
      .setLabels;
    const allowed = (block?.allowed ?? []) as string[];
    expect(allowed.length).toBe(ALLOWED_LABELS_MAX);
    expect(allowed[0]).toBe("t0");
    expect(block?.outsideAllowed).toBe("accept");
    const w = warnings.find((x) => x.code === "allowedLabelsClipped");
    expect(w?.params).toEqual({ count: 10, max: ALLOWED_LABELS_MAX });
    expect(warnings.some((x) => x.code === "protectedLabelsClipped")).toBe(
      false,
    );
    expect(() =>
      assertSettingsProtectedLabels(row.settings, undefined),
    ).not.toThrow();
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  test("a bundle within the ceiling is stored untouched, and warns about nothing", async () => {
    // The negative above is worth nothing without this: a clamp that ran always would pass it and
    // would be reshaping every ordinary bundle on the way in.
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com guardas de menos";
    (bundle.agent.settings as Record<string, unknown>).setLabels = {
      protected: ["agente-off", "testando-agente"],
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    expect(
      (row.settings as Record<string, Record<string, string[]>>).setLabels
        ?.protected,
    ).toEqual(["agente-off", "testando-agente"]);
    expect(warnings.some((x) => x.code === "protectedLabelsClipped")).toBe(
      false,
    );
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // The selection names Chatwoot instances and inboxes by the source deployment's ids: carried as is,
  // it would read whatever those ids mean where the bundle lands.
  test("a bundle's other-inbox selection is cleared on import and the block turned off, and says so", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com outras caixas";
    (bundle.agent.settings as Record<string, unknown>).otherInboxes = {
      enabled: true,
      inboxes: [{ instanceId: 3, inboxId: 12 }],
      maxConversations: 3,
      lookbackDays: 30,
      fullTranscriptMaxChars: 1500,
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    expect(
      (row.settings as Record<string, Record<string, unknown>>).otherInboxes,
    ).toEqual({
      enabled: false,
      inboxes: [],
      maxConversations: 3,
      lookbackDays: 30,
      fullTranscriptMaxChars: 1500,
    });
    expect(warnings.some((x) => x.code === "otherInboxesCleared")).toBe(true);
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A BUNDLE IS A FILE, and one exported before the rename instructs the model to call a tool the
  // catalog does not have. The keys around it move, and so does the prose.
  test("a bundle whose PROMPT names the old tool has it moved, and says so", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com prompt antigo";
    bundle.agent.systemPrompt =
      "Use `assign_label` para marcar etapas. Nunca chame assign_labels nem xassign_labelx.";
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { systemPrompt: true },
    });
    expect(row.systemPrompt).toContain("`set_labels` para marcar etapas");
    // The word boundary: only the identifier moves, never somebody's own vocabulary.
    expect(row.systemPrompt).toContain("assign_labels");
    expect(row.systemPrompt).toContain("xassign_labelx");
    const w = warnings.find((x) => x.code === "promptToolRenamed");
    expect(w?.params).toEqual({ count: 1, name: "set_labels" });
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  test("...unless the bundle grants a CUSTOM tool under the old name", async () => {
    // Then the prompt means THAT tool, and moving the mention would point it at the native. Same
    // rule the key move follows, for the same reason.
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    bundle.agent.name = "Restaurada com tool propria";
    bundle.agent.systemPrompt = "Chame assign_label, que é a nossa própria.";
    // The GRANT is what makes the old name mean the operator's own tool; the component behind it is
    // the import's own business (an unknown one is dropped with its own warning).
    bundle.agent.tools = [
      ...bundle.agent.tools,
      { source: "HTTP", tool: "assign_label", enabledTools: ["assign_label"] },
    ] as typeof bundle.agent.tools;
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { systemPrompt: true },
    });
    expect(row.systemPrompt).toContain("assign_label");
    expect(row.systemPrompt).not.toContain("set_labels");
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A LEGACY NAME IS ONLY LEGACY WHILE NOTHING ELSE ANSWERS TO IT. `assign_label` is not native, so
  // an operator can create a tool under it, and a bundle from THAT agent means its own tool by the
  // key. Mapped blindly, the guard moves to `set_labels` while the custom tool,
  // which keeps its name, runs unguarded.
  test("a rule for a CUSTOM tool named assign_label stays on it", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "assign_label";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "assign_label";
    bundle.agent.name = "Vendedora com tool propria";
    (bundle.agent.settings as Record<string, unknown>).toolPreconditions = {
      assign_label: { kind: "attribute", scope: "contact", key: "da_custom" },
    };
    const { agent } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.agent.findFirstOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    const conds =
      (row.settings as Record<string, Record<string, { key?: string }>>)
        .toolPreconditions ?? {};
    // NOTE: `assign_label` is a legal custom name, so the tool is NOT renamed and neither is its rule.
    expect(conds.assign_label?.key).toBe("da_custom");
    expect(conds.set_labels).toBeUndefined();
    await suDb.toolDefinition.deleteMany({
      where: { tenantId: dstTenant, name: "assign_label" },
    });
    await suDb.agent.deleteMany({ where: { id: BigInt(agent.id) } });
  });

  // A bundle authored before a native took the name. The assembly reserves every native name, so a
  // tool imported under one would exist in the console and never reach the model, and this path
  // writes straight to the DB, past the service's refusal. Renamed the way the migration renames a
  // row already there (the first free `<name>_N`) and warned; the grant follows the tool, not the
  // name it had in the bundle.
  test("a bundled HTTP tool named after a native lands under a free name, warned, and its grant follows", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "skip_reply";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "skip_reply";
    // `skip_reply_2` already exists on the destination and is some other tool: the bundled one is
    // not stored onto it, and a second import of the same bundle lands on the row the first wrote.
    const existing = await suDb.toolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: "skip_reply_2",
        label: "Já existia",
        method: "GET",
        urlTemplate: "https://api.example.com/x",
        allowedHosts: ["api.example.com"],
      },
    });
    const first = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    const second = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    expect(
      await suDb.toolDefinition.findUnique({
        where: { id: existing.id },
        select: { name: true, label: true },
      }),
    ).toEqual({ name: "skip_reply_2", label: "Já existia" });
    const row = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "skip_reply_3" },
    });
    expect(row).not.toBeNull();
    expect(
      await suDb.toolDefinition.count({
        where: {
          tenantId: dstTenant,
          name: { in: ["skip_reply", "skip_reply_4"] },
        },
      }),
    ).toBe(0);
    expect(
      first.warnings.some(
        (w) =>
          w.code === "httpToolRenamed" &&
          w.params?.name === "skip_reply" &&
          w.params?.renamed === "skip_reply_3",
      ),
    ).toBe(true);
    expect(
      second.warnings.some(
        (w) => w.code === "httpToolReused" && w.params?.name === "skip_reply_3",
      ),
    ).toBe(true);
    for (const { agent } of [first, second]) {
      const grants = await suDb.agentToolSelection.findMany({
        where: { agentId: BigInt(agent.id), source: "HTTP" },
        select: { toolDefinitionId: true },
      });
      expect(grants.map((g) => g.toolDefinitionId)).toEqual([row?.id ?? null]);
    }
  });

  // A bundle can carry the suffix itself (`calculator` and `calculator_2` side by side). Choosing the
  // free name only against stored rows would give the native one `_2`, "reuse" the genuine `_2` onto
  // it, and two grants for one row would break the unique index and abort the whole import. The
  // bundle's own names are taken before any suffix is chosen.
  test("a bundle carrying both a native name and its suffix keeps two rows and two grants", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool || !bundle.components)
      throw new Error("bundle missing lookup_order");
    tool.name = "calculator";
    bundle.components.httpTools.push({
      ...structuredClone(tool),
      name: "calculator_2",
      label: "Segunda",
    });
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source !== "HTTP")
      throw new Error("bundle missing the HTTP grant");
    grant.tool = "calculator";
    bundle.agent.tools.push({ ...grant, tool: "calculator_2" });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { startsWith: "calculator" } },
      select: { id: true, name: true, label: true },
      orderBy: { name: "asc" },
    });
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["calculator_2", "Segunda"],
      ["calculator_3", "Buscar pedido"],
    ]);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolRenamed" && w.params?.renamed === "calculator_3",
      ),
    ).toBe(true);
    expect(warnings.some((w) => w.code === "httpToolReused")).toBe(false);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "HTTP" },
      select: { toolDefinitionId: true },
    });
    expect(new Set(grants.map((g) => g.toolDefinitionId))).toEqual(
      new Set(rows.map((r) => r.id)),
    );
  });

  // The destination can hold two rows the model reads as one name: legacy `Foo` and `foo` both
  // derive `foo`. Picking `[0]` off an unordered read would bind the grant to whichever the database
  // lists first, another URL with another credential, with nothing on screen saying which one.
  test("a grant whose name matches two stored rows is reported, never guessed", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool || !bundle.components)
      throw new Error("bundle missing lookup_order");
    tool.name = "ambigua";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source !== "HTTP")
      throw new Error("bundle missing the HTTP grant");
    grant.tool = "ambigua";
    // Two rows the model reads as one name, written past the service the way a legacy row was.
    for (const [name, host] of [
      ["Ambigua", "a.example.com"],
      ["AMBIGUA", "b.example.com"],
    ] as Array<[string, string]>) {
      await suDb.toolDefinition.create({
        data: {
          tenantId: dstTenant,
          name,
          label: name,
          urlTemplate: `https://${host}/x`,
          allowedHosts: [host],
        },
      });
    }

    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(
      warnings.some(
        (w) => w.code === "httpGrantAmbiguous" && w.params?.name === "ambigua",
      ),
    ).toBe(true);
    // No grant at all is the point: binding to either row is the failure being avoided.
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { in: ["Ambigua", "AMBIGUA"] } },
      select: { id: true },
    });
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "HTTP" },
      select: { toolDefinitionId: true },
    });
    for (const r of rows) {
      expect(grants.some((g) => g.toolDefinitionId === r.id)).toBe(false);
    }
    await suDb.toolDefinition.deleteMany({
      where: { tenantId: dstTenant, name: { in: ["Ambigua", "AMBIGUA"] } },
    });
  });

  // Two DISTINCT bundled tools can normalize to the same identifier ("buscar pedido" and
  // "buscar_pedido"). Without counting names this loop already CLAIMED, the row the first just wrote
  // would read as a same-kind REUSE for the second: its definition discarded and both grants
  // collapsed onto one row. A claimed name is occupied like any other, so the second takes the next
  // suffix.
  test("two bundled tools whose names normalize alike keep two rows", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool || !bundle.components)
      throw new Error("bundle missing lookup_order");
    // The FIRST one is stored under its own name, which is the case that decides where the claim is
    // recorded: a component that was not renamed occupies its name just as much as one that was.
    tool.name = "buscar_pedido";
    bundle.components.httpTools.push({
      ...structuredClone(tool),
      name: "buscar pedido",
      label: "Segunda",
    });
    bundle.components.httpTools.push({
      ...structuredClone(tool),
      name: "buscar  pedido",
      label: "Terceira",
    });
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source !== "HTTP")
      throw new Error("bundle missing the HTTP grant");
    grant.tool = "buscar_pedido";
    bundle.agent.tools.push({ ...grant, tool: "buscar pedido" });
    bundle.agent.tools.push({ ...grant, tool: "buscar  pedido" });
    // A turn review rule naming each of the three, which declare when they acted: each rule entry
    // goes to the row its own tool was stored as, by the bundle's exact spelling.
    for (const h of bundle.components.httpTools)
      if (h.name.startsWith("buscar")) h.actedWhen = { path: "id" };
    const settings = bundle.agent.settings as Record<string, unknown>;
    settings.guardrails = {
      ...((settings.guardrails as Record<string, unknown> | undefined) ?? {}),
      enabled: true,
      turnReview: {
        enabled: true,
        judge: false,
        rules: [
          {
            name: "pedido",
            pattern: "pedido",
            note: "n",
            unlessTools: [
              "http-tool:buscar_pedido",
              "http-tool:buscar pedido",
              "http-tool:buscar  pedido",
            ],
          },
        ],
      },
    };
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { startsWith: "buscar_pedido" } },
      select: { id: true, name: true, label: true },
      orderBy: { name: "asc" },
    });
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["buscar_pedido", "Buscar pedido"],
      ["buscar_pedido_2", "Segunda"],
      ["buscar_pedido_3", "Terceira"],
    ]);
    expect(warnings.some((w) => w.code === "httpToolReused")).toBe(false);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolRenamed" &&
          w.params?.name === "buscar pedido" &&
          w.params?.renamed === "buscar_pedido_2",
      ),
    ).toBe(true);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolRenamed" &&
          w.params?.name === "buscar  pedido" &&
          w.params?.renamed === "buscar_pedido_3",
      ),
    ).toBe(true);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "HTTP" },
      select: { toolDefinitionId: true },
    });
    expect(new Set(grants.map((g) => g.toolDefinitionId))).toEqual(
      new Set(rows.map((r) => r.id)),
    );
    const stored = await suDb.agent.findUniqueOrThrow({
      where: { id: BigInt(agent.id) },
      select: { settings: true },
    });
    expect(
      (
        stored.settings as {
          guardrails: { turnReview: { rules: { unlessTools: string[] }[] } };
        }
      ).guardrails.turnReview.rules[0]?.unlessTools,
    ).toEqual(rows.map((r) => `http:${r.id}`));
  });

  // Only the templates that will actually be imported reserve their `send_<slug>` name. A template
  // the loop below skips (unreadable, or named like one the destination already has) publishes no
  // tool, so renaming a bundled tool off that name would be for nothing: the grant follows the
  // rename, but a prompt naming the tool stops finding it.
  test("a tool keeps its name when the template that would take it is skipped", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool || !bundle.components)
      throw new Error("bundle missing lookup_order");
    tool.name = "send_relatorio";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source !== "HTTP")
      throw new Error("bundle missing the HTTP grant");
    grant.tool = "send_relatorio";
    const starter = documentStarter("quote", "pt-BR");
    if (!starter) throw new Error("no starter");
    bundle.components = {
      ...bundle.components,
      documentTemplates: [
        {
          // Refused by `templateMetadataProblem`, so the template below is skipped and never
          // publishes `send_relatorio`.
          name: "",
          slug: "relatorio",
          description: null,
          blocks: starter.blocks,
          fields: starter.fields,
          style: starter.style,
          numberPrefix: null,
          enabled: true,
        } as never,
      ],
    };
    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(warnings.some((w) => w.code === "documentTemplateInvalid")).toBe(
      true,
    );
    expect(
      await suDb.documentTemplate.count({
        where: { tenantId: dstTenant, slug: "relatorio" },
      }),
    ).toBe(0);
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { startsWith: "send_relatorio" } },
      select: { name: true },
    });
    expect(rows.map((r) => r.name)).toEqual(["send_relatorio"]);
    expect(warnings.some((w) => w.code === "httpToolRenamed")).toBe(false);
  });

  // The renamed name is decided by the bundle alone, and a row already under it is reused like every
  // other same-name component. Choosing it past the stored rows would store the tool again on every
  // import of the same bundle (`_2`, then `_3`), each agent bound to its own copy.
  test("importing the same bundle twice binds both agents to one renamed row", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "handoff_to_human";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "handoff_to_human";
    const first = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    const second = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { startsWith: "handoff_to_human" } },
      select: { id: true, name: true },
    });
    expect(rows.map((r) => r.name)).toEqual(["handoff_to_human_2"]);
    expect(
      second.warnings.some(
        (w) =>
          w.code === "httpToolReused" &&
          w.params?.name === "handoff_to_human_2",
      ),
    ).toBe(true);
    for (const { agent } of [first, second]) {
      const grants = await suDb.agentToolSelection.findMany({
        where: { agentId: BigInt(agent.id), source: "HTTP" },
        select: { toolDefinitionId: true },
      });
      expect(grants.map((g) => g.toolDefinitionId)).toEqual([
        rows[0]?.id ?? null,
      ]);
    }
  });

  // A bundle can carry the same native-named component twice (a hand-edited file). A suffix per
  // occurrence would let the last one overwrite the grant mapping, and the two grants would collide
  // on the unique index and abort the import. The name is chosen once per bundle name, and two
  // grants on one row are one grant.
  test("the same native-named tool twice in a bundle lands once, and its two grants collapse to one", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool || !bundle.components)
      throw new Error("bundle missing lookup_order");
    tool.name = "set_custom_attribute";
    bundle.components.httpTools.push({
      ...structuredClone(tool),
      label: "Cópia",
    });
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source !== "HTTP")
      throw new Error("bundle missing the HTTP grant");
    grant.tool = "set_custom_attribute";
    bundle.agent.tools.push({ ...grant });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.toolDefinition.findMany({
      where: {
        tenantId: dstTenant,
        name: { startsWith: "set_custom_attribute" },
      },
      select: { id: true, name: true, label: true },
    });
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["set_custom_attribute_2", "Buscar pedido"],
    ]);
    expect(warnings.filter((w) => w.code === "httpToolRenamed")).toHaveLength(
      1,
    );
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolReused" &&
          w.params?.name === "set_custom_attribute_2",
      ),
    ).toBe(true);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "HTTP" },
      select: { toolDefinitionId: true },
    });
    expect(grants.map((g) => g.toolDefinitionId)).toEqual([
      rows[0]?.id ?? null,
    ]);
  });

  // The console derives the name from the label on every save, so a renamed row whose label still
  // derived the reserved name could not be saved again from there. The label follows
  // the name where it derived the old one, and is the operator's own otherwise.
  test("a renamed tool's label follows the name where the console would derive the old one", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "private_note";
    tool.label = "Private note";
    await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "private_note_2" },
      select: { label: true },
    });
    expect(row?.label).toBe("Private note 2");
    expect(normalizeToolName(row?.label ?? "")).toBe("private_note_2");
  });

  // A label at the authoring limit (200) that derives the name cannot carry the suffix
  // without passing the limit, which would lock the row out of the console the other way; it
  // becomes the name itself, which derives to itself.
  test("a renamed tool's label at the authoring limit becomes the name", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "react_to_message";
    tool.label = `react${" ".repeat(185)}to message`;
    await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.toolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "react_to_message_2" },
      select: { label: true },
    });
    expect(row?.label).toBe("react_to_message_2");
  });

  // The rename is recorded and reported only after the checks that can skip the component, or a
  // native-named tool with a method this version does not send would be announced as imported
  // under a name no row carries, next to the warning that it was not imported.
  test("a native-named tool skipped for its method is not reported as renamed", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "get_current_time";
    (tool as { method?: string }).method = "OPTIONS";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "get_current_time";
    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpToolMethodUnsupported" &&
          w.params?.name === "get_current_time",
      ),
    ).toBe(true);
    expect(warnings.some((w) => w.code === "httpToolRenamed")).toBe(false);
    expect(
      await suDb.toolDefinition.count({
        where: {
          tenantId: dstTenant,
          name: { startsWith: "get_current_time" },
        },
      }),
    ).toBe(0);
    expect(
      warnings.some(
        (w) =>
          w.code === "httpGrantNotFound" &&
          w.params?.name === "get_current_time",
      ),
    ).toBe(true);
  });

  // A code tool is a component like an HTTP tool. The body travels with the bundle
  // (it is the tool; a bundle without it imports a grant pointing at nothing) and the grant names
  // the tool by NAME. The body stays under the secret scanner: a key pasted into a comparison is
  // exactly what the scanner exists to catch, and there is no credential to name instead.
  test("export bundles the granted code tool, body included, and its grant by name", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const code = exp.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    expect(code?.code).toContain("input.cpf");
    expect(code?.label).toBe("Validar CPF");
    expect(code?.description).toBe("Valida o dígito verificador de um CPF.");
    expect(code?.enabled).toBe(true);
    expect(Object.keys(code?.inputSchema ?? {})).toEqual(["cpf"]);
    expect(exp.agent.tools).toContainEqual({
      source: "CODE",
      tool: "validar_cpf",
    });
    // The grant travels without the components too: it is a reference, and the component is what
    // makes the reference resolvable on a destination that never saw the tool.
    const bare = await exportAgent(srcCtx(), srcAgentId, appDb);
    expect(bare.agent.tools).toContainEqual({
      source: "CODE",
      tool: "validar_cpf",
    });
  });

  test("import creates the bundled code tool and its grant; a second import reuses the row, warned", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    // NOTE: a name of its own, so this test owns the row it asserts on whatever imported before
    // it.
    code.name = "validar_cnpj";
    code.label = "Validar CNPJ";
    // NOTE: JSON-Schema-shaped, the way a hand-edited bundle spells it: the import writes past
    // the service, so it canonicalizes on the way in the way the service does.
    code.inputSchema = {
      type: "object",
      properties: { cnpj: { type: "string", description: "CNPJ" } },
      required: ["cnpj"],
    };
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "validar_cnpj";
    const first = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    const row = await suDb.codeToolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "validar_cnpj" },
    });
    expect(row?.label).toBe("Validar CNPJ");
    expect(row?.description).toBe("Valida o dígito verificador de um CPF.");
    expect(row?.code).toBe(code.code);
    expect(row?.enabled).toBe(true);
    expect(Object.keys(row?.inputSchema as object)).toEqual(["cnpj"]);
    expect(first.warnings.some((w) => w.code === "codeToolReused")).toBe(false);
    expect(first.warnings.some((w) => w.code === "codeGrantNotFound")).toBe(
      false,
    );
    const second = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    expect(
      await suDb.codeToolDefinition.count({
        where: { tenantId: dstTenant, name: "validar_cnpj" },
      }),
    ).toBe(1);
    expect(second.warnings).toContainEqual({
      code: "codeToolReused",
      params: { name: "validar_cnpj" },
      target: { kind: "codeTool", name: "validar_cnpj" },
    });
    for (const { agent } of [first, second]) {
      const grants = await suDb.agentToolSelection.findMany({
        where: { agentId: BigInt(agent.id), source: "CODE" },
        select: { codeToolDefinitionId: true },
      });
      expect(grants.map((g) => g.codeToolDefinitionId)).toEqual([
        row?.id ?? null,
      ]);
    }
  });

  // The same two rules an HTTP tool answers to, and a third one of its own. A native's name is
  // reserved by the assembly, so the tool moves to the first free `<name>_N`. And ONE
  // namespace reaches the model: the service refuses a code tool named like an HTTP tool where it
  // is typed (code-tools/service.ts), so a stored HTTP row under the name cannot be reused the way
  // a same-kind row is, and the tool moves to a free name too. Either way the grant follows.
  test("a bundled code tool named after a native, or like an HTTP tool the destination has, lands under a free name and its grant follows", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code || !bundle.components?.codeTools) {
      throw new Error("bundle missing validar_cpf");
    }
    code.name = "set_labels";
    code.label = "Set labels";
    bundle.components.codeTools.push({
      ...structuredClone(code),
      name: "consultar_cep",
      label: "Consultar CEP",
    });
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "set_labels";
    bundle.agent.tools.push({ source: "CODE", tool: "consultar_cep" });
    await suDb.toolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: "consultar_cep",
        label: "Consultar CEP (HTTP)",
        method: "GET",
        urlTemplate: "https://api.example.com/cep",
        allowedHosts: ["api.example.com"],
      },
    });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.codeToolDefinition.findMany({
      where: {
        tenantId: dstTenant,
        OR: [
          { name: { startsWith: "set_labels" } },
          { name: { startsWith: "consultar_cep" } },
        ],
      },
      select: { id: true, name: true, label: true },
      orderBy: { name: "asc" },
    });
    // NOTE: the label follows the name where the console would derive the old one from it, the
    // same rule as an HTTP tool's.
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["consultar_cep_2", "Consultar CEP 2"],
      ["set_labels_2", "Set labels 2"],
    ]);
    expect(warnings).toContainEqual({
      code: "codeToolRenamed",
      params: { name: "set_labels", renamed: "set_labels_2" },
      target: { kind: "codeTool", name: "set_labels_2" },
    });
    expect(warnings).toContainEqual({
      code: "codeToolRenamed",
      params: { name: "consultar_cep", renamed: "consultar_cep_2" },
      target: { kind: "codeTool", name: "consultar_cep_2" },
    });
    expect(warnings.some((w) => w.code === "codeToolReused")).toBe(false);
    expect(warnings.some((w) => w.code === "codeGrantNotFound")).toBe(false);
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "CODE" },
      select: { codeToolDefinitionId: true },
    });
    expect(new Set(grants.map((g) => g.codeToolDefinitionId))).toEqual(
      new Set(rows.map((r) => r.id)),
    );
  });

  // A bundle is a FILE: hand-edited, or written by a version whose rules differ. A name the model
  // could never be offered (empty, spaced, past 64 characters) does not just store a bad row: the
  // provider refuses the whole function list, so the agent granted it answers nothing at all. The
  // import writes past the service that would refuse it, so it normalizes to the same identifier
  // the console derives from a label, and says so as a rename. The label and the description are
  // clipped to what the service stores, or the row could never be saved from the console again.
  test("a bundled tool whose name no provider would accept is stored under a normalized one, warned, with its grant following", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    code.name = "Validar CPF do cliente!";
    code.label = "L".repeat(400);
    code.description = "D".repeat(5000);
    grant.tool = code.name;
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.codeToolDefinition.findFirst({
      where: { tenantId: dstTenant, name: "validar_cpf_do_cliente" },
      select: { id: true, label: true, description: true },
    });
    expect(row?.label.length).toBe(200);
    expect(row?.description.length).toBe(2000);
    expect(warnings).toContainEqual({
      code: "codeToolRenamed",
      params: {
        name: "Validar CPF do cliente!",
        renamed: "validar_cpf_do_cliente",
      },
      target: { kind: "codeTool", name: "validar_cpf_do_cliente" },
    });
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "CODE" },
      select: { codeToolDefinitionId: true },
    });
    expect(grants.map((g) => g.codeToolDefinitionId)).toEqual([
      row?.id ?? null,
    ]);
  });

  // The namespace the import writes into is five kinds, not two: a document template publishes
  // `send_<slug>` and is assembled BEFORE either tool table, so a bundled tool landing on that name
  // is the one the assembly drops, and the grant survives pointing at a row the model never sees.
  test("a bundled code tool named after a document's tool moves out of its way", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    code.name = "send_laudo_tecnico";
    code.label = "Send laudo tecnico";
    grant.tool = "send_laudo_tecnico";
    await suDb.documentTemplate.create({
      data: {
        tenantId: dstTenant,
        name: "Laudo técnico",
        slug: "laudo_tecnico",
        blocks: [],
        fields: [],
        style: {},
      },
    });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.codeToolDefinition.findFirst({
      where: {
        tenantId: dstTenant,
        name: { startsWith: "send_laudo_tecnico" },
      },
      select: { id: true, name: true },
    });
    expect(row?.name).toBe("send_laudo_tecnico_2");
    expect(warnings).toContainEqual({
      code: "codeToolRenamed",
      params: {
        name: "send_laudo_tecnico",
        renamed: "send_laudo_tecnico_2",
      },
      target: { kind: "codeTool", name: "send_laudo_tecnico_2" },
    });
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "CODE" },
      select: { codeToolDefinitionId: true },
    });
    expect(grants.map((g) => g.codeToolDefinitionId)).toEqual([
      row?.id ?? null,
    ]);
    await suDb.documentTemplate.deleteMany({
      where: { tenantId: dstTenant, slug: "laudo_tecnico" },
    });
  });

  // A data table answers under `query_<slug>` and holds the two write names of its slug as well.
  test("a bundled code tool named after a data table's tool moves out of its way", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (!code || grant?.source !== "CODE") {
      throw new Error("bundle missing validar_cpf");
    }
    code.name = "insert_estoque";
    code.label = "Insert estoque";
    grant.tool = "insert_estoque";
    await suDb.dataTable.create({
      data: { tenantId: dstTenant, name: "Estoque", slug: "estoque" },
    });
    await importAgent(dstCtx(), bundle, appDb);
    const row = await suDb.codeToolDefinition.findFirst({
      where: { tenantId: dstTenant, name: { startsWith: "insert_estoque" } },
      select: { name: true },
    });
    expect(row?.name).toBe("insert_estoque_2");
    await suDb.dataTable.deleteMany({ where: { tenantId: dstTenant } });
  });

  // Two more names the bundle can carry that the model already answers with something else: a RAG
  // built-in (which exists whenever a knowledge base is granted, and which the assembly builds
  // first), and a template of the SAME bundle, whose `send_<slug>` tool does not exist in the
  // database yet when the tool loops choose their names.
  test("an imported code tool named after a RAG tool, or after this bundle's own template, moves", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code || !bundle.components?.codeTools) {
      throw new Error("bundle missing validar_cpf");
    }
    code.name = "search_knowledge";
    code.label = "Search knowledge";
    bundle.components.codeTools.push({
      ...structuredClone(code),
      name: "send_contrato_bundle",
      label: "Send contrato bundle",
    });
    // A REAL starter, not an empty shell: only a template that will actually be imported
    // reserves its `send_<slug>` name, and `blocks: []` is refused by the validity gate, so the
    // fixture would be asserting a rename for a template that never publishes anything.
    const bundleStarter = documentStarter("quote", "pt-BR");
    if (!bundleStarter) throw new Error("no starter");
    bundle.components.documentTemplates = [
      ...(bundle.components.documentTemplates ?? []),
      {
        name: "Contrato bundle",
        slug: "contrato_bundle",
        description: null,
        blocks: bundleStarter.blocks,
        fields: bundleStarter.fields,
        style: bundleStarter.style,
        numberPrefix: null,
        enabled: true,
      } as never,
    ];
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "search_knowledge";
    bundle.agent.tools.push({ source: "CODE", tool: "send_contrato_bundle" });

    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.codeToolDefinition.findMany({
      where: {
        tenantId: dstTenant,
        OR: [
          { name: { startsWith: "search_knowledge" } },
          { name: { startsWith: "send_contrato_bundle" } },
        ],
      },
      select: { name: true },
      orderBy: { name: "asc" },
    });
    expect(rows.map((r) => r.name)).toEqual([
      "search_knowledge_2",
      "send_contrato_bundle_2",
    ]);
    expect(
      warnings.filter((w) => w.code === "codeToolRenamed").length,
    ).toBeGreaterThanOrEqual(2);
    await suDb.documentTemplate.deleteMany({
      where: { tenantId: dstTenant, slug: "contrato_bundle" },
    });
  });

  // The import writes past the services in BOTH directions, so the namespace question is asked in
  // both: a bundled template whose `send_<slug>` a destination tool already holds is skipped, the
  // way one whose name another template holds is. And a bundle can carry blank metadata (hand
  // edited, or written by a build with other rules), which the services refuse and which would
  // leave a row nothing can save again.
  test("a bundled template whose tool name is taken is skipped, and blank metadata falls back to the name", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    code.name = "sem_rotulo";
    code.label = "   ";
    code.description = "  ";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "sem_rotulo";
    const starter = documentStarter("quote", "pt-BR");
    if (!starter) throw new Error("no starter");
    bundle.components = {
      ...(bundle.components as NonNullable<typeof bundle.components>),
      documentTemplates: [
        {
          name: "Nota fiscal",
          slug: "nota_fiscal",
          description: null,
          blocks: starter.blocks,
          fields: starter.fields,
          style: starter.style,
          numberPrefix: null,
          enabled: true,
        } as never,
      ],
    };
    // The destination already publishes that name, as a code tool.
    await suDb.codeToolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: "send_nota_fiscal",
        label: "Send nota fiscal",
        description: "d",
        inputSchema: {},
        code: "return 1",
      },
    });

    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(
      await suDb.documentTemplate.count({
        where: { tenantId: dstTenant, slug: "nota_fiscal" },
      }),
    ).toBe(0);
    expect(
      warnings.some(
        (w) =>
          w.code === "documentToolNameTaken" &&
          w.params?.name === "Nota fiscal",
      ),
    ).toBe(true);
    const stored = await suDb.codeToolDefinition.findFirstOrThrow({
      where: { tenantId: dstTenant, name: "sem_rotulo" },
      select: { label: true, description: true },
    });
    expect(stored).toEqual({
      label: "sem_rotulo",
      description: "sem_rotulo",
    });
    await suDb.codeToolDefinition.deleteMany({
      where: { tenantId: dstTenant, name: "send_nota_fiscal" },
    });
  });

  // What the normalization had to CHANGE is the operator's to review: an imported schema that loses
  // something on the way into the compact map changes which arguments the model may send, and the
  // import is presented for review precisely so nothing changes silently.
  test("a schema the import had to adjust is reported, not swallowed", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    code.name = "schema_ajustado";
    // NOTE: Standard JSON Schema: accepted, and converted to the compact map, which is a change
    // the operator has to know about, because it is the contract the model is offered.
    code.inputSchema = {
      type: "object",
      properties: { cpf: { type: "string" } },
      required: ["cpf"],
    } as never;
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "schema_ajustado";
    // ...and a body that does not parse is stored on purpose, so the RECIPIENT has to hear it here
    // rather than from a failed call in production.
    code.code = "return input.cpf.";
    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(
      warnings.some(
        (w) =>
          w.code === "toolSchemaAdjusted" &&
          w.params?.name === "schema_ajustado",
      ),
    ).toBe(true);
    expect(
      warnings.some(
        (w) =>
          w.code === "codeToolBodyWarning" &&
          w.params?.name === "schema_ajustado" &&
          String(w.params?.reason).includes("line 1"),
      ),
    ).toBe(true);
    const row = await suDb.codeToolDefinition.findFirstOrThrow({
      where: { tenantId: dstTenant, name: "schema_ajustado" },
      select: { inputSchema: true },
    });
    expect(row.inputSchema).toEqual({
      cpf: { type: "string", required: true },
    });
  });

  // Reuse is decided by the name the MODEL sees. A row written before names were canonicalized is
  // stored `Legado_Foo` and answers to `legado_foo`, so an exact lookup would miss it and insert a
  // SECOND row under the same model-facing name: two catalog entries, one name, and the assembly
  // dropping whichever came second.
  test("an imported tool whose name a legacy row already answers to is reused, not duplicated", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    code.name = "legado_foo";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = "legado_foo";
    const legacy = await suDb.codeToolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: "Legado_Foo",
        label: "Legado foo",
        description: "d",
        inputSchema: {},
        code: "return 1",
      },
    });

    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const rows = await suDb.codeToolDefinition.findMany({
      where: {
        tenantId: dstTenant,
        name: { in: ["Legado_Foo", "legado_foo"] },
      },
      select: { id: true },
    });
    expect(rows.map((r) => r.id)).toEqual([legacy.id]);
    expect(
      warnings.some(
        (w) => w.code === "codeToolReused" && w.params?.name === "legado_foo",
      ),
    ).toBe(true);
    // ...and the grant points at the row that already existed.
    const grants = await suDb.agentToolSelection.findMany({
      where: { agentId: BigInt(agent.id), source: "CODE" },
      select: { codeToolDefinitionId: true },
    });
    expect(grants.map((g) => g.codeToolDefinitionId)).toEqual([legacy.id]);
    await suDb.codeToolDefinition.delete({ where: { id: legacy.id } });
  });

  // A rename has to fit inside the ceiling it is renaming for. A 64-character name is legal, and
  // `<name>_2` is 66: refused by the provider with the whole function list for a code tool, and
  // normalized back to the original by the HTTP builder, which silently undoes the rename.
  test("a rename of a name already at the 64-character ceiling stays inside it", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const code = bundle.components?.codeTools?.find(
      (c) => c.name === "validar_cpf",
    );
    if (!code) throw new Error("bundle missing validar_cpf");
    const long = `l${"o".repeat(62)}g`;
    expect(long.length).toBe(64);
    code.name = long;
    code.label = long;
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "CODE" && g.tool === "validar_cpf",
    );
    if (grant?.source !== "CODE") throw new Error("bundle missing the grant");
    grant.tool = long;
    // The destination already holds the name, under the other kind.
    await suDb.toolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: long,
        label: "Held by HTTP",
        urlTemplate: "https://api.example.com/x",
        allowedHosts: ["api.example.com"],
      },
    });
    const { warnings } = await importAgent(dstCtx(), bundle, appDb);
    const stored = await suDb.codeToolDefinition.findFirst({
      where: { tenantId: dstTenant, name: { startsWith: long.slice(0, 40) } },
      select: { name: true },
    });
    expect(stored?.name.length).toBeLessThanOrEqual(64);
    expect(stored?.name.endsWith("_2")).toBe(true);
    // And the label follows the STORED name: it derived the bundled one, so a label left deriving a
    // name the row could not take is a tool the console cannot save again (the suffix is read off
    // the stored name, which the trimming moved).
    const storedRow = await suDb.codeToolDefinition.findFirstOrThrow({
      where: { tenantId: dstTenant, name: stored?.name },
      select: { label: true },
    });
    // NOTE: asserted as the QUESTION, not as the text. `${long} 2` is 66 characters and
    // normalizes back to 64 with the suffix cut, so it derives the name the row could not take:
    // the console submits that name on every save and the tool cannot be saved again. What the
    // label owes is deriving the name the row actually has.
    expect(normalizeToolName(storedRow.label)).toBe(stored?.name ?? "");
    expect(
      warnings.some(
        (w) =>
          w.code === "codeToolRenamed" && w.params?.renamed === stored?.name,
      ),
    ).toBe(true);
  });

  // The mirror of the cross-kind rule above. The HTTP service refuses a name a code tool holds
  // where it is typed (tool-definitions/service.ts asks the code table), and this path writes
  // past the service, so a bundled HTTP tool named like a code tool the destination stores would
  // land as a pair the assembly drops one of. It moves to the first free `<name>_N` instead, and
  // a second import of the same bundle lands on that row.
  test("a bundled HTTP tool named like a code tool the destination has lands under a free name, warned, and its grant follows", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const bundle = structuredClone(exp);
    const tool = bundle.components?.httpTools.find(
      (h) => h.name === "lookup_order",
    );
    if (!tool) throw new Error("bundle missing lookup_order");
    tool.name = "calcular_frete";
    tool.label = "Calcular frete";
    const grant = bundle.agent.tools.find(
      (g) => g?.source === "HTTP" && g.tool === "lookup_order",
    );
    if (grant?.source === "HTTP") grant.tool = "calcular_frete";
    const held = await suDb.codeToolDefinition.create({
      data: {
        tenantId: dstTenant,
        name: "calcular_frete",
        label: "Calcular frete (código)",
        description: "Calcula o frete.",
        code: "return 0;",
      },
    });
    const first = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    const rows = await suDb.toolDefinition.findMany({
      where: { tenantId: dstTenant, name: { startsWith: "calcular_frete" } },
      select: { id: true, name: true, label: true },
    });
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["calcular_frete_2", "Calcular frete 2"],
    ]);
    expect(first.warnings).toContainEqual({
      code: "httpToolRenamed",
      params: { name: "calcular_frete", renamed: "calcular_frete_2" },
      target: { kind: "tool", name: "calcular_frete_2" },
    });
    expect(first.warnings.some((w) => w.code === "httpToolReused")).toBe(false);
    // The code tool the destination had is untouched: the rename was the bundled tool's.
    expect(
      await suDb.codeToolDefinition.findUnique({
        where: { id: held.id },
        select: { name: true },
      }),
    ).toEqual({ name: "calcular_frete" });
    const second = await importAgent(dstCtx(), structuredClone(bundle), appDb);
    expect(
      second.warnings.some(
        (w) =>
          w.code === "httpToolReused" && w.params?.name === "calcular_frete_2",
      ),
    ).toBe(true);
    for (const { agent } of [first, second]) {
      const grants = await suDb.agentToolSelection.findMany({
        where: { agentId: BigInt(agent.id), source: "HTTP" },
        select: { toolDefinitionId: true },
      });
      expect(grants.map((g) => g.toolDefinitionId)).toEqual([
        rows[0]?.id ?? null,
      ]);
    }
  });

  // A grant naming a code tool the destination does not have (a bundle exported without
  // components) is dropped with a warning naming it, like an HTTP grant is.
  test("a CODE grant with no tool to land on is dropped, warned", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb);
    const bundle = structuredClone(exp);
    // NOTE: only the unresolvable grant, so the count below is about it and not about the
    // fixture's own code tool, which earlier imports already stored on the destination.
    bundle.agent.tools = bundle.agent.tools.filter((g) => g?.source !== "CODE");
    bundle.agent.tools.push({ source: "CODE", tool: "nunca_existiu" });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    expect(warnings).toContainEqual({
      code: "codeGrantNotFound",
      params: { name: "nunca_existiu" },
      target: { kind: "codeTool", name: "nunca_existiu" },
    });
    expect(
      await suDb.agentToolSelection.count({
        where: { agentId: BigInt(agent.id), source: "CODE" },
      }),
    ).toBe(0);
  });

  // `run_code` was once a native, so a bundle exported from such a build names it in the NATIVE
  // allowlist. The write boundary refuses an unknown native where it is
  // typed; here the name is dropped, said, and the rest of the allowlist lands.
  test("a NATIVE grant naming a tool this build does not have imports without it, warned", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb);
    const bundle = structuredClone(exp);
    bundle.agent.tools.push({
      source: "NATIVE",
      enabledTools: ["run_code", "calculator"],
    });
    const { agent, warnings } = await importAgent(dstCtx(), bundle, appDb);
    const native = await suDb.agentToolSelection.findFirst({
      where: { agentId: BigInt(agent.id), source: "NATIVE" },
      select: { enabledTools: true },
    });
    expect(native?.enabledTools).toEqual(["calculator"]);
    expect(warnings).toContainEqual({
      code: "nativeToolUnknown",
      params: { name: "run_code" },
    });
  });
});

// Phase 5: ?documents=true bundles the KB documents' SOURCE TEXT; import recreates them as UNINDEXED
// (no ingest job) for manual re-indexing; document content is exempt from the secret scan.
describe.skipIf(!dbUp)("agent export/import with KB documents", () => {
  let srcTenant = 0n;
  let dstTenant = 0n;
  let srcAgentId = 0n;

  const srcCtx = (): TenantContext => ({
    tenantId: srcTenant,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const dstCtx = (): TenantContext => ({
    tenantId: dstTenant,
    userId: null,
    role: "TENANT_ADMIN",
  });

  beforeAll(async () => {
    const s = await suDb.tenant.create({
      data: { name: "DocsSrc", slug: `docs-src-${process.pid}` },
    });
    srcTenant = s.id;
    const d = await suDb.tenant.create({
      data: { name: "DocsDst", slug: `docs-dst-${process.pid}` },
    });
    dstTenant = d.id;

    const kb = await suDb.knowledgeBase.create({
      data: { tenantId: srcTenant, name: "DocsKB", chunkSize: 700 },
    });
    await suDb.knowledgeDocument.createMany({
      data: [
        {
          tenantId: srcTenant,
          knowledgeBaseId: kb.id,
          title: "Guia",
          sourceType: "text",
          content: "Conteúdo do guia.",
          status: "READY",
          chunkCount: 1,
        },
        {
          tenantId: srcTenant,
          knowledgeBaseId: kb.id,
          title: "Chaves",
          sourceType: "file",
          fileName: "keys.txt",
          mimeType: "text/plain",
          // Secret-shaped string INSIDE a document: must NOT trip the export's secret scanner
          // (document content is tenant content, deliberately exempt).
          content: "A chave de exemplo é sk-abcdef0123456789abcdefghij.",
          status: "READY",
          chunkCount: 1,
        },
      ],
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId: srcTenant,
        name: "Docs Agent",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {},
      },
    });
    srcAgentId = agent.id;
    await suDb.agentToolSelection.create({
      data: {
        tenantId: srcTenant,
        agentId: srcAgentId,
        source: "RAG",
        enabledTools: ["search_knowledge"],
        knowledgeBaseIds: [kb.id],
      },
    });
  });

  afterAll(async () => {
    for (const tid of [srcTenant, dstTenant]) {
      if (!tid) continue;
      for (const table of [
        "agent_tool_selections",
        "scheduler_jobs",
        "knowledge_chunks",
        "knowledge_documents",
        "knowledge_bases",
        "agents",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tid}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
  });

  test("export with ?documents bundles source text (last field) and exempts it from the scanner", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
      includeDocuments: true,
    });
    const kb = exp.components?.knowledgeBases.find((k) => k.name === "DocsKB");
    expect(kb?.documents).toHaveLength(2);
    expect(kb?.documents?.map((doc) => doc.title).sort()).toEqual([
      "Chaves",
      "Guia",
    ]);
    // The secret-shaped content survived (would have thrown if scanned).
    const keys = kb?.documents?.find((doc) => doc.title === "Chaves");
    expect(keys?.content).toContain("sk-abcdef0123456789abcdefghij");
    expect(keys?.fileName).toBe("keys.txt");
    // documents is appended LAST on each KB object.
    const kbKeys = Object.keys(kb ?? {});
    expect(kbKeys[kbKeys.length - 1]).toBe("documents");
  });

  test("export WITHOUT ?documents omits document text (back-compat)", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
    });
    const kb = exp.components?.knowledgeBases.find((k) => k.name === "DocsKB");
    expect(kb).toBeDefined();
    expect(kb?.documents).toBeUndefined();
  });

  test("import recreates documents as UNINDEXED with NO ingest job; content preserved", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
      includeDocuments: true,
    });
    const jobsBefore = await suDb.schedulerJob.count({
      where: { tenantId: dstTenant, kind: "RAG_INGEST" },
    });
    const { warnings } = await importAgent(dstCtx(), exp, appDb);
    const kb = await suDb.knowledgeBase.findFirst({
      where: { tenantId: dstTenant, name: "DocsKB" },
      select: { id: true },
    });
    const docs = await suDb.knowledgeDocument.findMany({
      where: { knowledgeBaseId: kb?.id },
      select: { title: true, status: true, content: true, chunkCount: true },
    });
    expect(docs).toHaveLength(2);
    expect(docs.every((doc) => doc.status === "UNINDEXED")).toBe(true);
    expect(docs.every((doc) => doc.chunkCount === 0)).toBe(true);
    expect(docs.find((doc) => doc.title === "Guia")?.content).toBe(
      "Conteúdo do guia.",
    );
    // Manual re-ingest: import must NOT enqueue any RAG_INGEST job.
    const jobsAfter = await suDb.schedulerJob.count({
      where: { tenantId: dstTenant, kind: "RAG_INGEST" },
    });
    expect(jobsAfter).toBe(jobsBefore);
    // NOTE: Creating the docs is SILENT (only reuse warns); the editor's live "needs indexing"
    // alert surfaces them instead, so no kbDocsImported warning: the UNINDEXED rows are the contract.
    expect(warnings.some((w) => (w.code as string) === "kbDocsImported")).toBe(
      false,
    );
  });

  test("re-import into a tenant that already has the base skips the bundled docs (no duplication)", async () => {
    const exp = await exportAgent(srcCtx(), srcAgentId, appDb, {
      includeComponents: true,
      includeDocuments: true,
    });
    const { warnings } = await importAgent(dstCtx(), exp, appDb);
    const reused = warnings.find((w) => w.code === "kbReusedDocsSkipped");
    // NOTE: Field NAMES pinned, for the same reason as `unknownGrantSourceSkipped` above: `n` here
    // would pluralize on a count that is not there.
    expect(Object.keys(reused?.params ?? {}).sort()).toEqual([
      "count",
      "n",
      "name",
    ]);
    expect(reused?.params?.name).toBe("DocsKB");
    expect(reused?.params?.count).toBeGreaterThan(0);
    // NOTE: The legacy name carries the SAME number, not a stale one.
    expect(reused?.params?.n).toBe(reused?.params?.count);
    const kb = await suDb.knowledgeBase.findFirst({
      where: { tenantId: dstTenant, name: "DocsKB" },
      select: { id: true },
    });
    const docCount = await suDb.knowledgeDocument.count({
      where: { knowledgeBaseId: kb?.id },
    });
    expect(docCount).toBe(2);
  });
});

// An imported base arrives without its help center source: the address belongs to the company the
// bundle came from. Its documents keep their article ids, because without them setting the source at
// the destination would read every one as curated and create a second copy of each article.
describe.skipIf(!dbUp)("agent export/import with a knowledge source", () => {
  // Long enough that a shortened list would drop ids and cut one in half.
  const LEFT_OUT = Array.from({ length: 60 }, (_, i) => 1001 + i);
  let srcTenant = 0n;
  let dstTenant = 0n;
  let srcAgentId = 0n;
  const ctxOf = (tenantId: bigint): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });

  async function agentWithBase(
    name: string,
    source: Record<string, unknown> | null,
  ): Promise<bigint> {
    const kb = await suDb.knowledgeBase.create({
      data: { tenantId: srcTenant, name },
    });
    if (source) {
      await suDb.knowledgeSource.create({
        data: {
          tenantId: srcTenant,
          knowledgeBaseId: kb.id,
          kind: "chatwoot_portal",
          config: source as never,
          intervalMinutes: 30,
        },
      });
    }
    await suDb.knowledgeDocument.createMany({
      data: [
        {
          tenantId: srcTenant,
          knowledgeBaseId: kb.id,
          title: "Prazo de reembolso",
          sourceType: "chatwoot_portal",
          content: "MARCADOR-102",
          externalId: "102",
          sourceUrl: "https://ajuda.x.com.br/hc/ajuda/articles/102-prazo",
          status: "READY",
        },
        {
          tenantId: srcTenant,
          knowledgeBaseId: kb.id,
          title: "Nota curada",
          sourceType: "text",
          content: "CURADO",
          status: "READY",
        },
      ],
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId: srcTenant,
        name: `Agente ${name}`,
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {},
      },
    });
    await suDb.agentToolSelection.create({
      data: {
        tenantId: srcTenant,
        agentId: agent.id,
        source: "RAG",
        enabledTools: ["search_knowledge"],
        knowledgeBaseIds: [kb.id],
      },
    });
    return agent.id;
  }

  beforeAll(async () => {
    srcTenant = (
      await suDb.tenant.create({
        data: { name: "KsSrc", slug: `ks-src-${process.pid}` },
      })
    ).id;
    dstTenant = (
      await suDb.tenant.create({
        data: { name: "KsDst", slug: `ks-dst-${process.pid}` },
      })
    ).id;
    srcAgentId = await agentWithBase("PortalKB", {
      baseUrl: "https://ajuda.x.com.br",
      slug: "ajuda",
      locale: "pt-BR",
      excludeIds: LEFT_OUT,
    });
  });

  afterAll(async () => {
    for (const tid of [srcTenant, dstTenant]) {
      if (!tid) continue;
      for (const table of [
        "agent_tool_selections",
        "scheduler_jobs",
        "knowledge_sources",
        "knowledge_documents",
        "knowledge_bases",
        "agents",
        "audit_logs",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tid}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
  });

  test("the base arrives without its source, with a warning naming it, and keeps the article ids", async () => {
    const exp = await exportAgent(ctxOf(srcTenant), srcAgentId, appDb, {
      includeComponents: true,
      includeDocuments: true,
    });
    const kbExp = exp.components?.knowledgeBases.find(
      (k) => k.name === "PortalKB",
    );
    expect(kbExp?.source).toEqual({
      kind: "chatwoot_portal",
      baseUrl: "https://ajuda.x.com.br",
      slug: "ajuda",
      locale: "pt-BR",
      excludeIds: LEFT_OUT,
      intervalMinutes: 30,
    });
    const { warnings } = await importAgent(ctxOf(dstTenant), exp, appDb);
    expect(
      warnings.filter((w) => w.code.startsWith("knowledgeSource")),
    ).toEqual([
      {
        code: "knowledgeSourceNotConnected",
        params: {
          name: "PortalKB",
          url: "https://ajuda.x.com.br",
          slug: "ajuda",
          locale: "pt-BR",
          intervalMinutes: 30,
          excluded: LEFT_OUT.join(", "),
        },
        target: { kind: "knowledge", name: "PortalKB" },
      },
    ]);
    const kb = await suDb.knowledgeBase.findFirst({
      where: { tenantId: dstTenant, name: "PortalKB" },
      include: { source: true },
    });
    expect(kb).not.toBeNull();
    expect(kb?.source).toBeNull();
    const docs = await suDb.knowledgeDocument.findMany({
      where: { knowledgeBaseId: kb?.id },
      orderBy: { title: "asc" },
      select: { title: true, externalId: true, sourceUrl: true },
    });
    expect(docs).toEqual([
      { title: "Nota curada", externalId: null, sourceUrl: null },
      {
        title: "Prazo de reembolso",
        externalId: "102",
        sourceUrl: "https://ajuda.x.com.br/hc/ajuda/articles/102-prazo",
      },
    ]);
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId: dstTenant, kind: "KNOWLEDGE_SOURCE_SYNC" },
      }),
    ).toBe(0);
  });

  test("a base that had no source imports with no source warning", async () => {
    const agentId = await agentWithBase("SemFonteKB", null);
    const exp = await exportAgent(ctxOf(srcTenant), agentId, appDb, {
      includeComponents: true,
    });
    const { warnings } = await importAgent(ctxOf(dstTenant), exp, appDb);
    expect(
      warnings.filter((w) => w.code.startsWith("knowledgeSource")),
    ).toEqual([]);
  });

  test("a bundle whose source the write would refuse imports the base without it, with a warning", async () => {
    const exp = await exportAgent(ctxOf(srcTenant), srcAgentId, appDb, {
      includeComponents: true,
      includeDocuments: true,
    });
    const kbExp = exp.components?.knowledgeBases.find(
      (k) => k.name === "PortalKB",
    );
    if (!kbExp?.source) throw new Error("the bundle has no source");
    kbExp.name = "PortalKB-2";
    kbExp.source.baseUrl = "file:///tmp/portal";
    // Two documents claiming one article: the first keeps the id, the import does not fail.
    kbExp.documents = [
      ...(kbExp.documents ?? []),
      {
        title: "Cópia",
        sourceType: "chatwoot_portal",
        content: "MARCADOR-102-bis",
        externalId: "102",
        sourceUrl: "https://ajuda.x.com.br/hc/ajuda/articles/102-bis",
      },
    ];
    const { warnings } = await importAgent(ctxOf(dstTenant), exp, appDb);
    expect(
      warnings
        .filter((w) => w.code.startsWith("knowledgeSource"))
        .map((w) => w.code),
    ).toEqual(["knowledgeSourceUnusable"]);
    const kb = await suDb.knowledgeBase.findFirst({
      where: { tenantId: dstTenant, name: "PortalKB-2" },
      include: { source: true },
    });
    expect(kb).not.toBeNull();
    expect(kb?.source).toBeNull();
    const withId = await suDb.knowledgeDocument.findMany({
      where: { knowledgeBaseId: kb?.id, externalId: "102" },
      select: { content: true },
    });
    expect(withId).toEqual([{ content: "MARCADOR-102" }]);
  });
});
