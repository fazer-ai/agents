import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import { updateAgent } from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import { toolUpdate } from "@/modules/mcp/write-agents";
import {
  createToolDefinition,
  deleteToolDefinition,
  toolReferences,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";

// An operator's HTTP tool excuses a turn review rule only by its own declaration of when it acted
// (`actedWhen`). These tests hold the write side of that: which declarations a tool may store, which
// rules an agent may save and how they store the tool (by its ref), what renaming, switching off and
// deleting the tool do to the rules that name it, and how an export and an import carry them.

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

const RULE = {
  name: "promessa-pedido",
  pattern: "pedido registrado",
  note: "Registre o pedido antes de dizer isso.",
};

const TOOL = {
  label: "Registra pedido",
  method: "POST" as const,
  urlTemplate: "https://8.8.8.8/pedido",
  allowedHosts: ["8.8.8.8"],
};

async function refusal(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error("the write was accepted");
}

describe.skipIf(!dbUp)("an operator's tool in a turn review rule", () => {
  let tenantId = 0n;
  let agentA = 0n;
  let agentB = 0n;
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const principal = (): VerifiedToken => ({
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  });
  const rulesOf = async (agentId: bigint) =>
    (
      (
        await (su as PrismaClient).agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        })
      ).settings as {
        guardrails?: { turnReview?: { rules?: Record<string, unknown>[] } };
      }
    ).guardrails?.turnReview?.rules ?? [];
  const saveRule = (agentId: bigint, unlessTools: string[]) =>
    updateAgent(
      ctx(),
      agentId,
      {
        settings: {
          guardrails: {
            enabled: true,
            turnReview: {
              enabled: true,
              judge: false,
              rules: [{ ...RULE, unlessTools }],
            },
          },
        },
      },
      app as PrismaClient,
    );
  const mcpSaveRule = (agentId: bigint, unlessTools: string[]) =>
    agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        dry_run: false,
        guardrails: {
          enabled: true,
          turnReview: {
            enabled: true,
            judge: false,
            rules: [{ ...RULE, unlessTools }],
          },
        },
      } as never,
      { base: app as PrismaClient },
    ) as Promise<{ ok: boolean; error?: string }>;
  const mcpPreviewRule = (agentId: bigint, unlessTools: string[]) =>
    agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        guardrails: {
          enabled: true,
          turnReview: {
            enabled: true,
            judge: false,
            rules: [{ ...RULE, unlessTools }],
          },
        },
      } as never,
      { base: app as PrismaClient },
    ) as Promise<{ ok: boolean; error?: string }>;

  beforeAll(async () => {
    tenantId = (
      await (su as PrismaClient).tenant.create({
        data: { name: "To1882", slug: `to1882-${process.pid}` },
      })
    ).id;
    agentA = (
      await (su as PrismaClient).agent.create({
        data: { tenantId, name: "Agente A", systemPrompt: "p" },
      })
    ).id;
    agentB = (
      await (su as PrismaClient).agent.create({
        data: { tenantId, name: "Agente B", systemPrompt: "p" },
      })
    ).id;
  });
  beforeEach(async () => {
    await (su as PrismaClient).agent.updateMany({
      where: { tenantId },
      data: { settings: {} },
    });
    await (su as PrismaClient).toolDefinition.deleteMany({
      where: { tenantId },
    });
  });
  afterAll(async () => {
    await su?.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("a tool stores its declaration only with a path, or with an appointment whose id is the proof", async () => {
    const base = app as PrismaClient;
    const noPath = await refusal(
      createToolDefinition(
        ctx(),
        { ...TOOL, name: "registra_pedido", actedWhen: {} },
        base,
      ),
    );
    const equalsOnly = await refusal(
      createToolDefinition(
        ctx(),
        { ...TOOL, name: "registra_pedido", actedWhen: { equals: "x" } },
        base,
      ),
    );
    expect([
      [noPath.statusCode, noPath.translationKey, noPath.field],
      [equalsOnly.statusCode, equalsOnly.translationKey],
    ]).toEqual([
      [400, "errors.toolActedWhenPathRequired", "actedWhen.path"],
      [400, "errors.toolActedWhenEqualsNeedsPath"],
    ]);
    const tool = await createToolDefinition(
      ctx(),
      {
        ...TOOL,
        name: "registra_pedido",
        actedWhen: { path: "status", equals: "confirmed" },
      },
      base,
    );
    expect(tool.actedWhen).toEqual({ path: "status", equals: "confirmed" });
    // An empty expected value is "the path exists", stored without it.
    const exists = await updateToolDefinition(
      ctx(),
      BigInt(tool.id),
      { actedWhen: { path: "pedido.id", equals: "" } },
      base,
    );
    expect(exists.actedWhen).toEqual({ path: "pedido.id" });
    // Through MCP the same refusal, in the preview and in the apply.
    for (const dry_run of [undefined, false]) {
      const r = (await toolUpdate(
        principal(),
        {
          tool_id: tool.id,
          acted_when: {},
          ...(dry_run === false ? { dry_run } : {}),
        },
        { base },
      )) as { ok: boolean; error?: string };
      expect([r.ok, /path/.test(r.error ?? "")]).toEqual([false, true]);
    }
    // With an appointment the switch stands on its own, and taking the appointment away is refused.
    const booking = await updateToolDefinition(
      ctx(),
      BigInt(tool.id),
      {
        appointment: { action: "cancel", idPath: "booking.id" },
        actedWhen: {},
      },
      base,
    );
    expect(booking.actedWhen).toEqual({});
    const orphan = await refusal(
      updateToolDefinition(ctx(), BigInt(tool.id), { appointment: null }, base),
    );
    expect(orphan.translationKey).toBe("errors.toolActedWhenPathRequired");
  });

  test("a rule takes one of the account's tools that declares when it acted, by name or ref, and stores its ref", async () => {
    const base = app as PrismaClient;
    const undeclared = await createToolDefinition(
      ctx(),
      { ...TOOL, name: "consulta_pedido" },
      base,
    );
    const tool = await createToolDefinition(
      ctx(),
      {
        ...TOOL,
        name: "registra_pedido",
        actedWhen: { path: "status", equals: "confirmed" },
      },
      base,
    );
    const ref = `http:${tool.id}`;
    const e = await refusal(saveRule(agentA, ["consulta_pedido"]));
    const byRef = await refusal(saveRule(agentA, [`http:${undeclared.id}`]));
    const unknown = await refusal(saveRule(agentA, ["nao_existe"]));
    const missing = await refusal(saveRule(agentA, ["http:999999999"]));
    expect([
      [e.statusCode, e.field, e.translationKey, e.translationParams?.expected],
      byRef.field,
      unknown.field,
      missing.field,
    ]).toEqual([
      [
        400,
        "guardrails.turnReview.rules.0.unlessTools.0",
        "errors.invalidSettingsValue",
        "a product tool, or one of your HTTP tools that declares when it acted",
      ],
      "guardrails.turnReview.rules.0.unlessTools.0",
      "guardrails.turnReview.rules.0.unlessTools.0",
      "guardrails.turnReview.rules.0.unlessTools.0",
    ]);
    for (const save of [mcpPreviewRule, mcpSaveRule]) {
      const r = await save(agentA, ["consulta_pedido"]);
      expect([r.ok, /unlessTools\.0/.test(r.error ?? "")]).toEqual([
        false,
        true,
      ]);
    }
    expect(await rulesOf(agentA)).toEqual([]);
    // The declared one is taken by both doors, beside a product tool, and stored by its ref.
    await saveRule(agentA, ["handoff_to_human", "registra_pedido"]);
    expect((await rulesOf(agentA))[0]?.unlessTools).toEqual([
      "handoff_to_human",
      ref,
    ]);
    const viaMcp = await mcpSaveRule(agentB, [ref]);
    expect([viaMcp.ok, (await rulesOf(agentB))[0]?.unlessTools]).toEqual([
      true,
      [ref],
    ]);
    // Declared later, the tool that was refused is taken.
    await updateToolDefinition(
      ctx(),
      BigInt(undeclared.id),
      { actedWhen: { path: "id" } },
      base,
    );
    await saveRule(agentA, ["consulta_pedido"]);
    expect((await rulesOf(agentA))[0]?.unlessTools).toEqual([
      `http:${undeclared.id}`,
    ]);
  });

  test("renaming the tool leaves the rules on it; switching it off or deleting it keeps them, and an untouched save still goes through", async () => {
    const base = app as PrismaClient;
    const tool = await createToolDefinition(
      ctx(),
      {
        ...TOOL,
        name: "registra_pedido",
        actedWhen: { path: "status", equals: "confirmed" },
      },
      base,
    );
    const ref = `http:${tool.id}`;
    await saveRule(agentA, ["registra_pedido", "handoff_to_human"]);
    // Agent B names the tool without being granted it.
    await saveRule(agentB, [ref]);
    await (su as PrismaClient).agentToolSelection.create({
      data: {
        tenantId,
        agentId: agentA,
        source: "HTTP",
        toolDefinitionId: BigInt(tool.id),
        knowledgeBaseIds: [],
      },
    });
    const refs = await toolReferences(ctx(), BigInt(tool.id), base);
    expect([refs.agents.map((a) => a.name), refs.turnRuleAgents]).toEqual([
      ["Agente A"],
      [
        { id: String(agentA), name: "Agente A" },
        { id: String(agentB), name: "Agente B" },
      ],
    ]);

    // Renamed, the rules still hold the same tool, and a new tool under the old name is not it.
    await updateToolDefinition(
      ctx(),
      BigInt(tool.id),
      { name: "registra_pedido_v2" },
      base,
    );
    const other = await createToolDefinition(
      ctx(),
      { ...TOOL, name: "registra_pedido", actedWhen: { path: "id" } },
      base,
    );
    expect([
      (await rulesOf(agentA))[0]?.unlessTools,
      (await rulesOf(agentB))[0]?.unlessTools,
      (await toolReferences(ctx(), BigInt(other.id), base)).turnRuleAgents,
    ]).toEqual([[ref, "handoff_to_human"], [ref], []]);

    await updateToolDefinition(
      ctx(),
      BigInt(tool.id),
      { actedWhen: null },
      base,
    );
    expect((await rulesOf(agentB))[0]?.unlessTools).toEqual([ref]);
    // The stored rule saves again as it is, through both doors, and by the tool's name, which reaches
    // the ref the rule already carries. Agent A carries it too, so its name is no new ask there either,
    // while a rule naming it anew is refused.
    await saveRule(agentB, [ref]);
    expect((await mcpSaveRule(agentB, [ref])).ok).toBe(true);
    await saveRule(agentB, ["registra_pedido_v2"]);
    expect((await rulesOf(agentB))[0]?.unlessTools).toEqual([ref]);
    await (su as PrismaClient).agent.update({
      where: { id: agentB },
      data: { settings: {} },
    });
    const offByName = await refusal(saveRule(agentB, ["registra_pedido_v2"]));
    expect(offByName.field).toBe("guardrails.turnReview.rules.0.unlessTools.0");

    await deleteToolDefinition(ctx(), BigInt(tool.id), base);
    await saveRule(agentA, [ref, "handoff_to_human"]);
    expect((await rulesOf(agentA))[0]?.unlessTools).toEqual([
      ref,
      "handoff_to_human",
    ]);
    // A kept ref is the same ref wherever it now sits: removing the chip before it saves.
    await saveRule(agentA, ["handoff_to_human", ref]);
    await saveRule(agentA, [ref]);
    expect((await mcpSaveRule(agentA, [ref])).ok).toBe(true);
    expect((await rulesOf(agentA))[0]?.unlessTools).toEqual([ref]);
    // A ref the stored rules do not carry is still asked.
    const added = await refusal(saveRule(agentA, [ref, "http:999999999"]));
    expect(added.field).toBe("guardrails.turnReview.rules.0.unlessTools.1");
  });

  test("an exported agent carries the tool's name, and the import stores the ref of the tool that answers to it there", async () => {
    const base = app as PrismaClient;
    const tool = await createToolDefinition(
      ctx(),
      {
        ...TOOL,
        name: "registra_pedido",
        actedWhen: { path: "status", equals: "confirmed" },
      },
      base,
    );
    const gone = await createToolDefinition(
      ctx(),
      { ...TOOL, name: "apagada", actedWhen: { path: "id" } },
      base,
    );
    await saveRule(agentA, [
      "handoff_to_human",
      `http:${tool.id}`,
      `http:${gone.id}`,
    ]);
    await deleteToolDefinition(ctx(), BigInt(gone.id), base);
    const bundle = await exportAgent(ctx(), agentA, base);
    const exported = (
      bundle.agent.settings as {
        guardrails: { turnReview: { rules: { unlessTools: string[] }[] } };
      }
    ).guardrails.turnReview.rules[0]?.unlessTools;
    expect(exported).toEqual(["handoff_to_human", "http-tool:registra_pedido"]);
    // Imported into the same account, the name finds the tool again by its ref.
    const imported = await importAgent(ctx(), bundle, base);
    expect((await rulesOf(BigInt(imported.agent.id)))[0]?.unlessTools).toEqual([
      "handoff_to_human",
      `http:${tool.id}`,
    ]);
    // A ref a bundle carries is another account's, and a name with no declared tool here is left
    // out, both named in the warnings.
    const foreign = structuredClone(bundle) as typeof bundle;
    (
      foreign.agent.settings as {
        guardrails: { turnReview: { rules: { unlessTools: string[] }[] } };
      }
    ).guardrails.turnReview.rules[0] = {
      ...RULE,
      unlessTools: [
        "handoff_to_human",
        " http:1 ",
        "http-tool:nao_existe",
        "registra_pedido",
      ],
    } as never;
    const second = await importAgent(ctx(), foreign, base);
    expect([
      (await rulesOf(BigInt(second.agent.id)))[0]?.unlessTools,
      second.warnings
        .filter((w) => w.code === "settingsValueDropped")
        .map((w) => w.params?.field)
        .sort(),
    ]).toEqual([
      ["handoff_to_human"],
      [
        "guardrails.turnReview.rules.0.unlessTools.1",
        "guardrails.turnReview.rules.0.unlessTools.2",
        "guardrails.turnReview.rules.0.unlessTools.3",
      ],
    ]);
  });

  test("an operator's tool that carries a pack tool's name travels as the operator's, beside the pack's", async () => {
    const base = app as PrismaClient;
    const tool = await createToolDefinition(
      ctx(),
      {
        ...TOOL,
        name: "calendar_create_event",
        actedWhen: { path: "id" },
      },
      base,
    );
    await saveRule(agentA, ["calendar_create_event", `http:${tool.id}`]);
    const bundle = await exportAgent(ctx(), agentA, base);
    const imported = await importAgent(ctx(), bundle, base);
    expect((await rulesOf(BigInt(imported.agent.id)))[0]?.unlessTools).toEqual([
      "calendar_create_event",
      `http:${tool.id}`,
    ]);
  });

  // Legacy rows can differ only in case (tool-definitions/namespace.ts). A name resolves as the grants
  // resolve it, to the row that carries it exactly, and that row's declaration is the one asked.
  test("a name two legacy rows answer to resolves to the exact one, and is refused when that one does not declare", async () => {
    const row = (name: string, actedWhen: unknown) =>
      (su as PrismaClient).toolDefinition.create({
        data: {
          tenantId,
          name,
          label: name,
          method: "POST",
          urlTemplate: TOOL.urlTemplate,
          allowedHosts: TOOL.allowedHosts,
          actedWhen: actedWhen as never,
        },
      });
    await row("Registra", { path: "id" });
    await row("registra", null);
    const e = await refusal(saveRule(agentA, ["registra"]));
    expect(e.field).toBe("guardrails.turnReview.rules.0.unlessTools.0");
    const exact = await row("consulta", { path: "id" });
    await row("Consulta", null);
    await saveRule(agentA, ["consulta"]);
    expect((await rulesOf(agentA))[0]?.unlessTools).toEqual([
      `http:${exact.id}`,
    ]);
  });
});
