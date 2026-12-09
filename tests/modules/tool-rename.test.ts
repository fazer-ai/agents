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
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { createCodeTool, updateCodeTool } from "@/modules/code-tools/service";
import { readDecisionsConfig, ruleStateKey } from "@/modules/decisions/config";
import { claimTriggerState } from "@/modules/decisions/trigger-state";
import {
  carryToolRenames,
  mocksUnderCurrentNames,
  renamedMockTargets,
  toolRenamedFrom,
} from "@/modules/tool-definitions/rename";
import {
  reserveNativeToolNames,
  reserveTenantNativeNames,
} from "@/modules/tool-definitions/reserve-native-names";
import {
  createToolDefinition,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { until } from "../utils/poll";

// A custom tool's name is what every agent setting refers to it by: a Decisions rule's action, the
// trigger state keyed by that rule, the grounding sources, the guards and notes. Renaming the tool,
// by an operator or off a name that became native, carries every one of them, and an import or a
// playground mock naming the old name reaches the tool under its new one.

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

const NATIVE = "set_conversation_priority";
let tenantId = 0n;
let otherTenantId = 0n;
let keyRef = "";
let convRowId = 0n;
const ctx = (t = tenantId): TenantContext => ({
  tenantId: t,
  userId: null,
  role: "TENANT_ADMIN",
});

function block(tools: string[]) {
  return {
    engine: "decisions",
    decisions: {
      provider: "typesafe",
      credentialRef: keyRef,
      questions: [{ name: "urgente", type: "yes_no", instructions: "x" }],
      rules: tools.map((tool) => ({
        when: [{ question: "urgente", minProbability: 0.7 }],
        action: { tool, args: {} },
      })),
    },
  };
}

function settingsNaming(tool: string, extra: Record<string, unknown> = {}) {
  return {
    monitoring: block([tool]),
    toolPreconditions: {
      [tool]: { kind: "attribute", scope: "contact", key: "cpf" },
    },
    toolGuidance: { [tool]: "Use when urgent." },
    guardrails: { factualGrounding: { sourceTools: [tool, "lookup"] } },
    ...extra,
  };
}

// The key a rule naming `tool` is kept under, built the way the engine builds it. Off a parsed rule
// with only the action moved, because the reader refuses a rule naming a native that is not an action.
function keyNaming(tool: string): string {
  const read = readDecisionsConfig(block(["placeholder_tool"]));
  if (!read.ok) throw new Error(read.problem);
  const rule = read.config.rules[0];
  if (!rule) throw new Error("no rule");
  return ruleStateKey({ ...rule, action: { ...rule.action, tool } });
}

async function agent(
  t: bigint,
  name: string,
  settings: Record<string, unknown>,
): Promise<bigint> {
  const a = await suDb.agent.create({
    data: {
      tenantId: t,
      name,
      systemPrompt: `Call ${NATIVE} when urgent.`,
      modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
      enabled: true,
      mode: "monitoring",
      settings: settings as never,
    },
  });
  return a.id;
}

async function httpRow(t: bigint, name: string): Promise<bigint> {
  const r = await suDb.toolDefinition.create({
    data: {
      tenantId: t,
      name,
      label: name,
      method: "POST",
      urlTemplate: "https://api.example.com/x",
      allowedHosts: ["api.example.com"],
    },
  });
  return r.id;
}

async function codeRow(t: bigint, name: string): Promise<bigint> {
  const r = await suDb.codeToolDefinition.create({
    data: {
      tenantId: t,
      name,
      label: name,
      description: "x",
      code: "return 1;",
    },
  });
  return r.id;
}

async function grant(
  t: bigint,
  agentId: bigint,
  row: { http?: bigint; code?: bigint },
): Promise<void> {
  await suDb.agentToolSelection.create({
    data: {
      tenantId: t,
      agentId,
      source: row.http ? "HTTP" : "CODE",
      toolDefinitionId: row.http ?? null,
      codeToolDefinitionId: row.code ?? null,
      knowledgeBaseIds: [],
      enabledTools: [],
    },
  });
}

async function settingsOf(id: bigint): Promise<Record<string, unknown>> {
  const a = await suDb.agent.findUniqueOrThrow({
    where: { id },
    select: { settings: true },
  });
  return a.settings as Record<string, unknown>;
}

function ruleTools(settings: Record<string, unknown>): unknown[] {
  const rules = (
    settings.monitoring as {
      decisions: { rules: { action: { tool: string } }[] };
    }
  ).decisions.rules;
  return rules.map((r) => r.action.tool);
}

async function wipe(t: bigint): Promise<void> {
  await suDb.$executeRaw`DELETE FROM decision_rule_states WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM decision_rule_claims WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM agent_tool_selections WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM integration_instances WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM agents WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM tool_definitions WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM code_tool_definitions WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM tool_renames WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM native_tool_name_reservations WHERE tenant_id = ${t}`;
  await suDb.$executeRaw`DELETE FROM audit_logs WHERE tenant_id = ${t}`;
}

describe.skipIf(!dbUp)("renaming a custom tool", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "rename", slug: `rename-${process.pid}` },
    });
    tenantId = t.id;
    const o = await suDb.tenant.create({
      data: { name: "rename2", slug: `rename2-${process.pid}` },
    });
    otherTenantId = o.id;
    const key = await suDb.vaultEntry.create({
      data: { tenantId, name: "ts", secret: encryptJson("k") },
      select: { id: true },
    });
    keyRef = `vault:${key.id}`;
    for (const tid of [tenantId, otherTenantId]) {
      const inst = await seedChatwootInstance(suDb, {
        tenantId: tid,
        accountId: 70,
        baseUrl: `https://chat.rename${tid}.example`,
      });
      const inbox = await suDb.inbox.create({
        data: {
          tenantId: tid,
          chatwootInstanceId: inst.id,
          chatwootInboxId: 9,
          name: "SAC",
        },
      });
      const conv = await suDb.conversation.create({
        data: {
          tenantId: tid,
          chatwootInstanceId: inst.id,
          chatwootConversationId: 5,
          inboxId: inbox.id,
          status: "open",
          threadId: chatwootThreadId(tid, inst.id, 5),
        },
      });
      if (tid === tenantId) convRowId = conv.id;
    }
  });

  beforeEach(async () => {
    await wipe(tenantId);
    await wipe(otherTenantId);
  });

  afterAll(async () => {
    if (dbUp) {
      for (const t of [tenantId, otherTenantId]) {
        if (!t) continue;
        await wipe(t);
        await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${t}`;
      }
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  describe("from the console", () => {
    test("an HTTP tool takes every setting that names it, and the agent keeps the grant", async () => {
      const td = await createToolDefinition(
        ctx(),
        {
          name: "abrir_ticket",
          label: "Abrir ticket",
          method: "POST",
          urlTemplate: "https://api.example.com/t",
          allowedHosts: ["api.example.com"],
          inputSchema: {},
        } as never,
        appDb,
      );
      const id = BigInt(td.id);
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      await updateToolDefinition(
        ctx(),
        id,
        { label: "Abrir chamado", name: "abrir_chamado" } as never,
        appDb,
      );
      const s = await settingsOf(a);
      expect(ruleTools(s)).toEqual(["abrir_chamado"]);
      expect(Object.keys(s.toolPreconditions as object)).toEqual([
        "abrir_chamado",
      ]);
      expect(Object.keys(s.toolGuidance as object)).toEqual(["abrir_chamado"]);
      expect(
        (s.guardrails as { factualGrounding: { sourceTools: string[] } })
          .factualGrounding.sourceTools,
      ).toEqual(["abrir_chamado", "lookup"]);
      expect(
        await suDb.agentToolSelection.count({
          where: { agentId: a, toolDefinitionId: id },
        }),
      ).toBe(1);
    });

    test("a code tool takes them too", async () => {
      const ct = await createCodeTool(
        ctx(),
        {
          name: "consultar_saldo",
          label: "Consultar saldo",
          description: "x",
          code: "return 1;",
        },
        appDb,
      );
      const id = BigInt(ct.tool.id);
      const a = await agent(tenantId, "A", settingsNaming("consultar_saldo"));
      await grant(tenantId, a, { code: id });
      await updateCodeTool(ctx(), id, { name: "verificar_saldo" }, appDb);
      const s = await settingsOf(a);
      expect(ruleTools(s)).toEqual(["verificar_saldo"]);
      expect(Object.keys(s.toolPreconditions as object)).toEqual([
        "verificar_saldo",
      ]);
    });

    test("a rule that already acted on a conversation stays acted, under its new key", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      const oldKey = keyNaming("abrir_ticket");
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: oldKey,
        },
      });
      await suDb.decisionRuleClaim.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          generation: 3n,
        },
      });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      const states = await suDb.decisionRuleState.findMany({
        where: { agentId: a },
        select: { ruleKey: true },
      });
      expect(states.map((r) => r.ruleKey)).toEqual([
        keyNaming("abrir_chamado"),
      ]);
      // The tick that read the old rules can no longer write under the old key.
      const claim = await suDb.decisionRuleClaim.findFirstOrThrow({
        where: { agentId: a },
      });
      expect(claim.generation).toBe(4n);
    });

    test("only the agents whose name resolved to this row follow it", async () => {
      // Two rows answer to `buscar` (written before names were canonicalized): B grants the code one.
      const http = await httpRow(tenantId, "buscar");
      const code = await codeRow(tenantId, "Buscar");
      const b = await agent(tenantId, "B", settingsNaming("buscar"));
      await grant(tenantId, b, { code });
      const e = await agent(tenantId, "E", settingsNaming("buscar"));
      await grant(tenantId, e, { http });
      await updateToolDefinition(
        ctx(),
        http,
        { name: "buscar_http" } as never,
        appDb,
      );
      expect(ruleTools(await settingsOf(b))).toEqual(["buscar"]);
      expect(ruleTools(await settingsOf(e))).toEqual(["buscar_http"]);
    });

    test("a refused rename moves nothing", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await httpRow(tenantId, "outra");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      const before = await settingsOf(a);
      const err = await updateToolDefinition(
        ctx(),
        id,
        { name: "outra" } as never,
        appDb,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AppError);
      expect(await settingsOf(a)).toEqual(before);
      expect(await suDb.toolRename.count({ where: { tenantId } })).toBe(0);
    });

    test("another tenant's agents naming the same tool are not touched", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await httpRow(otherTenantId, "abrir_ticket");
      const mine = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, mine, { http: id });
      const theirs = await agent(otherTenantId, "X", {
        ...settingsNaming("abrir_ticket"),
        monitoring: { engine: "llm" },
      });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      expect(
        Object.keys((await settingsOf(theirs)).toolPreconditions as object),
      ).toEqual(["abrir_ticket"]);
    });

    test("an agent whose toolpack answers to the name keeps its guard on the toolpack's tool", async () => {
      const id = await httpRow(tenantId, "calendar_create_event");
      const inst = await suDb.integrationInstance.create({
        data: { tenantId, catalogType: "GOOGLE_CALENDAR", name: "Agenda" },
      });
      const c = await agent(
        tenantId,
        "C",
        settingsNaming("calendar_create_event", {
          monitoring: { engine: "llm" },
        }),
      );
      await suDb.agentToolSelection.create({
        data: {
          tenantId,
          agentId: c,
          source: "INTEGRATION",
          integrationInstanceId: inst.id,
          knowledgeBaseIds: [],
          enabledTools: ["calendar_create_event"],
        },
      });
      const d = await agent(
        tenantId,
        "D",
        settingsNaming("calendar_create_event", {
          monitoring: { engine: "llm" },
        }),
      );
      await grant(tenantId, d, { http: id });
      const cBefore = await settingsOf(c);
      await updateToolDefinition(
        ctx(),
        id,
        { name: "agendar_externo" } as never,
        appDb,
      );
      expect(await settingsOf(c)).toEqual(cBefore);
      expect(
        Object.keys((await settingsOf(d)).toolPreconditions as object),
      ).toEqual(["agendar_externo"]);
    });

    test("a settings save that commits while the rename waits is kept, with the rename on top", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(
        tenantId,
        "A",
        settingsNaming("abrir_ticket", { monitoring: { engine: "llm" } }),
      );
      await grant(tenantId, a, { http: id });
      let rename: Promise<unknown> = Promise.resolve();
      await suDb.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM agents WHERE id = ${a} FOR UPDATE`;
        rename = updateToolDefinition(
          ctx(),
          id,
          { name: "abrir_chamado" } as never,
          appDb,
        );
        // The rename is waiting on the agent row this save holds.
        await until("the rename to wait on the agent row", async () => {
          const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query ILIKE '%"agents"%'`;
          return (w?.n ?? 0n) > 0n;
        });
        const s = (await tx.agent.findUniqueOrThrow({ where: { id: a } }))
          .settings as Record<string, unknown>;
        await tx.agent.update({
          where: { id: a },
          data: {
            settings: {
              ...s,
              toolGuidance: { ...(s.toolGuidance as object), outra: "Nova." },
            } as never,
          },
        });
      });
      await rename;
      const s = await settingsOf(a);
      expect(s.toolGuidance).toEqual({
        abrir_chamado: "Use when urgent.",
        outra: "Nova.",
      });
    });

    test("a tick that read the rules before the rename takes no state, and one that reads them again does", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: keyNaming("abrir_ticket"),
        },
      });
      const scope = { tenantId, agentId: a, conversationId: convRowId };
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      expect(
        await claimTriggerState(appDb, scope, undefined, [
          keyNaming("abrir_ticket"),
        ]),
      ).toBe("rules_changed");
      const fresh = await claimTriggerState(appDb, scope, undefined, [
        keyNaming("abrir_chamado"),
      ]);
      expect(fresh).not.toBe("rules_changed");
      expect(
        fresh && fresh !== "rules_changed" ? [...fresh.latched] : null,
      ).toEqual([keyNaming("abrir_chamado")]);
    });
  });

  describe("carrying several renames at once", () => {
    test("a key moving onto a name that is itself moving keeps its value, and so does the other", () => {
      const out = carryToolRenames(
        {
          toolPreconditions: { lookup: "guard-1", lookup_2: "guard-2" },
          toolGuidance: { lookup_2: "note-2", lookup: "note-1" },
        },
        new Map([
          ["lookup", "lookup_2"],
          ["lookup_2", "lookup_3"],
        ]),
      ) as Record<string, Record<string, string>>;
      expect(out.toolPreconditions).toEqual({
        lookup_2: "guard-1",
        lookup_3: "guard-2",
      });
      expect(out.toolGuidance).toEqual({
        lookup_2: "note-1",
        lookup_3: "note-2",
      });
    });
  });

  describe("off a name that became native, at boot", () => {
    test("a stored tool under the native moves to a free suffix with its references and fired state", async () => {
      const id = await httpRow(tenantId, NATIVE);
      const a = await agent(tenantId, "A", settingsNaming(NATIVE));
      await grant(tenantId, a, { http: id });
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: keyNaming(NATIVE),
        },
      });
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const row = await suDb.toolDefinition.findUniqueOrThrow({
        where: { id },
      });
      expect(row.name).toBe(`${NATIVE}_2`);
      const s = await settingsOf(a);
      expect(ruleTools(s)).toEqual([`${NATIVE}_2`]);
      expect(Object.keys(s.toolPreconditions as object)).toEqual([
        `${NATIVE}_2`,
      ]);
      expect(
        (await suDb.decisionRuleState.findMany({ where: { agentId: a } })).map(
          (r) => r.ruleKey,
        ),
      ).toEqual([keyNaming(`${NATIVE}_2`)]);
      const audits = await suDb.auditLog.findMany({
        where: { tenantId },
        select: { action: true, target: true },
        orderBy: { id: "asc" },
      });
      expect(audits).toEqual([
        { action: "tool.renamed_by_upgrade", target: `tool:${id}` },
        { action: "agent.prompt_names_renamed_tool", target: `agent:${a}` },
      ]);
    });

    test("the suffix skips a tool already there and a name an orphan rule calls", async () => {
      const legacy = await httpRow(tenantId, NATIVE);
      const unrelated = await httpRow(tenantId, `${NATIVE}_2`);
      const b = await agent(tenantId, "B", settingsNaming(`${NATIVE}_2`));
      await grant(tenantId, b, { http: unrelated });
      const d = await agent(tenantId, "D", settingsNaming(`${NATIVE}_3`));
      const bBefore = await settingsOf(b);
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id: legacy } }))
          .name,
      ).toBe(`${NATIVE}_4`);
      expect(
        (
          await suDb.toolDefinition.findUniqueOrThrow({
            where: { id: unrelated },
          })
        ).name,
      ).toBe(`${NATIVE}_2`);
      expect(await settingsOf(b)).toEqual(bBefore);
      expect(ruleTools(await settingsOf(d))).toEqual([`${NATIVE}_3`]);
    });

    test("an HTTP and a code row under the native: each agent's rule follows the row it grants", async () => {
      const http = await httpRow(tenantId, NATIVE);
      const code = await codeRow(tenantId, NATIVE);
      const b = await agent(tenantId, "B", settingsNaming(NATIVE));
      await grant(tenantId, b, { code });
      const e = await agent(tenantId, "E", settingsNaming(NATIVE));
      await grant(tenantId, e, { http });
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const httpName = (
        await suDb.toolDefinition.findUniqueOrThrow({ where: { id: http } })
      ).name;
      const codeName = (
        await suDb.codeToolDefinition.findUniqueOrThrow({ where: { id: code } })
      ).name;
      expect(httpName).not.toBe(codeName);
      expect(ruleTools(await settingsOf(b))).toEqual([codeName]);
      expect(ruleTools(await settingsOf(e))).toEqual([httpName]);
    });

    test("a rule calling the native with no tool behind it moves off it, so the other rules keep running", async () => {
      const a = await agent(tenantId, "A", {
        monitoring: block(["set_labels", NATIVE]),
      });
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const s = await settingsOf(a);
      expect(ruleTools(s)).toEqual(["set_labels", `${NATIVE}_2`]);
      expect(readDecisionsConfig(s.monitoring).ok).toBe(true);
    });

    test("a second boot changes nothing", async () => {
      const id = await httpRow(tenantId, NATIVE);
      const a = await agent(tenantId, "A", settingsNaming(NATIVE));
      await grant(tenantId, a, { http: id });
      await reserveNativeToolNames(appDb, [NATIVE]);
      const after = {
        settings: await settingsOf(a),
        name: (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } }))
          .name,
        renames: await suDb.toolRename.count({ where: { tenantId } }),
        audits: await suDb.auditLog.count({ where: { tenantId } }),
      };
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect({
        settings: await settingsOf(a),
        name: (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } }))
          .name,
        renames: await suDb.toolRename.count({ where: { tenantId } }),
        audits: await suDb.auditLog.count({ where: { tenantId } }),
      }).toEqual(after);
    });

    test("a tool restored under the native after the tenant was marked still moves", async () => {
      await reserveNativeToolNames(appDb, [NATIVE]);
      const id = await httpRow(tenantId, NATIVE);
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } })).name,
      ).toBe(`${NATIVE}_2`);
    });

    test("another tenant's tool under the same name moves only in that tenant", async () => {
      const mine = await httpRow(tenantId, NATIVE);
      const theirs = await httpRow(otherTenantId, "abrir_ticket");
      const x = await agent(otherTenantId, "X", {
        ...settingsNaming(`${NATIVE}_2`),
        monitoring: { engine: "llm" },
      });
      await grant(otherTenantId, x, { http: theirs });
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id: mine } }))
          .name,
      ).toBe(`${NATIVE}_2`);
      expect(
        Object.keys((await settingsOf(x)).toolPreconditions as object),
      ).toEqual([`${NATIVE}_2`]);
    });

    // The registry is the catalog: a name added to it is the whole change.
    test("a name added to the registry is applied by the next boot", async () => {
      const id = await httpRow(tenantId, "future_native");
      const a = await agent(tenantId, "A", settingsNaming("future_native"));
      await grant(tenantId, a, { http: id });
      await reserveNativeToolNames(appDb, [NATIVE, "future_native"]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } })).name,
      ).toBe("future_native_2");
      expect(ruleTools(await settingsOf(a))).toEqual(["future_native_2"]);
      expect(
        (
          await suDb.nativeToolNameReservation.findMany({
            where: { tenantId },
            select: { name: true },
            orderBy: { name: "asc" },
          })
        ).map((r) => r.name),
      ).toEqual(["future_native", NATIVE]);
    });

    test("a rename the migration made puts each agent's rule back on the row it grants", async () => {
      // The 20261207160000 migration renamed both rows and put every rule on the first.
      const http = await httpRow(tenantId, `${NATIVE}_2`);
      const code = await codeRow(tenantId, `${NATIVE}_3`);
      await suDb.toolRename.createMany({
        data: [
          {
            tenantId,
            kind: "http",
            toolId: http,
            fromName: NATIVE,
            toName: `${NATIVE}_2`,
            reason: "upgrade",
          },
          {
            tenantId,
            kind: "code",
            toolId: code,
            fromName: NATIVE,
            toName: `${NATIVE}_3`,
            reason: "upgrade",
          },
        ],
      });
      const b = await agent(tenantId, "B", settingsNaming(`${NATIVE}_2`));
      await grant(tenantId, b, { code });
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: b,
          conversationId: convRowId,
          ruleKey: keyNaming(NATIVE),
        },
      });
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      expect(ruleTools(await settingsOf(b))).toEqual([`${NATIVE}_3`]);
      expect(
        (await suDb.decisionRuleState.findMany({ where: { agentId: b } })).map(
          (r) => r.ruleKey,
        ),
      ).toEqual([keyNaming(`${NATIVE}_3`)]);
    });

    test("the repair leaves a rule the operator pointed at another row since", async () => {
      const http = await httpRow(tenantId, `${NATIVE}_2`);
      const code = await codeRow(tenantId, `${NATIVE}_3`);
      await suDb.toolRename.createMany({
        data: [
          {
            tenantId,
            kind: "http",
            toolId: http,
            fromName: NATIVE,
            toName: `${NATIVE}_2`,
            reason: "upgrade",
          },
          {
            tenantId,
            kind: "code",
            toolId: code,
            fromName: NATIVE,
            toName: `${NATIVE}_3`,
            reason: "upgrade",
          },
        ],
      });
      const both = await agent(tenantId, "Both", settingsNaming(`${NATIVE}_3`));
      await grant(tenantId, both, { http });
      await grant(tenantId, both, { code });
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      expect(ruleTools(await settingsOf(both))).toEqual([`${NATIVE}_3`]);
    });
  });

  describe("an import naming the old name", () => {
    async function bundleNaming(
      name: string,
      components: boolean,
    ): Promise<Record<string, unknown>> {
      const id = await httpRow(tenantId, "fonte_tmp");
      const src = await agent(tenantId, "Fonte", settingsNaming("fonte_tmp"));
      await grant(tenantId, src, { http: id });
      const exp = await exportAgent(ctx(), src, appDb, {
        includeComponents: components,
      });
      await suDb.agent.delete({ where: { id: src } });
      await suDb.toolDefinition.delete({ where: { id } });
      const text = JSON.stringify(exp).replaceAll("fonte_tmp", name);
      return JSON.parse(text);
    }

    async function importedAgent(bundle: unknown) {
      const { agent: a, warnings } = await importAgent(ctx(), bundle, appDb);
      if (process.env.DEBUG_1988) console.log(JSON.stringify(warnings));
      const id = BigInt(a.id);
      const grants = await suDb.agentToolSelection.findMany({
        where: { agentId: id },
        select: { toolDefinitionId: true },
      });
      return {
        settings: await settingsOf(id),
        grants: grants.map((g) => g.toolDefinitionId),
      };
    }

    test("without components, the grant and the rule land on the tool the boot renamed", async () => {
      const bundle = await bundleNaming(NATIVE, false);
      const legacy = await httpRow(tenantId, NATIVE);
      const unrelated = await httpRow(tenantId, `${NATIVE}_2`);
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const moved = (
        await suDb.toolDefinition.findUniqueOrThrow({ where: { id: legacy } })
      ).name;
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([legacy]);
      expect(got.grants).not.toContain(unrelated);
      expect(ruleTools(got.settings)).toEqual([moved]);
      expect(Object.keys(got.settings.toolPreconditions as object)).toEqual([
        moved,
      ]);
    });

    test("with components, the rule never lands on an unrelated tool under the suffix", async () => {
      const bundle = await bundleNaming(NATIVE, true);
      const legacy = await httpRow(tenantId, NATIVE);
      const unrelated = await httpRow(tenantId, `${NATIVE}_2`);
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const moved = (
        await suDb.toolDefinition.findUniqueOrThrow({ where: { id: legacy } })
      ).name;
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([legacy]);
      expect(ruleTools(got.settings)).toEqual([moved]);
      expect(Object.keys(got.settings.toolPreconditions as object)).toEqual([
        moved,
      ]);
      expect(ruleTools(got.settings)).not.toContain(`${NATIVE}_2`);
      expect(got.grants).not.toContain(unrelated);
    });

    test("with components and no tool left behind, a second import lands on the first one's row", async () => {
      const bundle = await bundleNaming(NATIVE, true);
      await httpRow(tenantId, `${NATIVE}_2`);
      const first = await importedAgent(structuredClone(bundle));
      const second = await importedAgent(structuredClone(bundle));
      expect(first.grants).toHaveLength(1);
      expect(second.grants).toEqual(first.grants);
      expect(ruleTools(first.settings)).toEqual([`${NATIVE}_3`]);
    });

    test("a bundled tool spelled in mixed case keeps its guard, and the native does not take it", async () => {
      // The tool and its grant spelled in mixed case, the settings by the name the model sees.
      const bundle = (await bundleNaming(NATIVE, true)) as {
        agent: { tools: { source: string; tool: string }[] };
        components: { httpTools: { name: string }[] };
      };
      for (const t of bundle.components.httpTools)
        t.name = "Set_Conversation_Priority";
      for (const g of bundle.agent.tools)
        if (g.source === "HTTP") g.tool = "Set_Conversation_Priority";
      const got = await importedAgent(bundle);
      const keys = Object.keys(got.settings.toolPreconditions as object);
      expect(keys).not.toContain(NATIVE);
      expect(keys).toEqual(ruleTools(got.settings) as string[]);
      expect(keys[0]).toMatch(/^set_conversation_priority_\d+$/);
    });

    test("an old name whose latest owner was deleted resolves to nothing, not to an older owner", async () => {
      const a = await httpRow(tenantId, "lookup");
      await updateToolDefinition(
        ctx(),
        a,
        { name: "lookup_a" } as never,
        appDb,
      );
      const b = await httpRow(tenantId, "lookup");
      await updateToolDefinition(
        ctx(),
        b,
        { name: "lookup_b" } as never,
        appDb,
      );
      await suDb.toolDefinition.delete({ where: { id: b } });
      expect(
        await runScopedOn(appDb, ctx(), (db) => toolRenamedFrom(db, "lookup")),
      ).toBeNull();
      const bundle = await bundleNaming("lookup", false);
      const got = await importedAgent(bundle);
      expect(got.grants).not.toContain(a);
    });

    test("an alias the bundle itself carries for another tool is not reused, and both guards stay", async () => {
      // `lookup` and `lookup_2` side by side in the bundle, each guarded.
      const bundle = (await bundleNaming("lookup", true)) as {
        agent: {
          tools: { source: string; tool: string }[];
          settings: Record<string, unknown>;
        };
        components: { httpTools: { name: string }[] };
      };
      const first = bundle.components.httpTools[0];
      const firstGrant = bundle.agent.tools.find((g) => g.source === "HTTP");
      if (!first || !firstGrant) throw new Error("bundle has no HTTP tool");
      bundle.components.httpTools.push({ ...first, name: "lookup_2" });
      bundle.agent.tools.push({ ...firstGrant, tool: "lookup_2" });
      bundle.agent.settings.monitoring = { engine: "llm" };
      bundle.agent.settings.toolPreconditions = {
        lookup: { kind: "attribute", scope: "contact", key: "cpf" },
        lookup_2: { kind: "attribute", scope: "contact", key: "email" },
      };
      bundle.agent.settings.toolGuidance = {};
      // The destination: a code tool holds `lookup`, and an earlier import stored `lookup` as `lookup_2`.
      await codeRow(tenantId, "lookup");
      const earlier = await httpRow(tenantId, "lookup_2");
      await suDb.toolRename.create({
        data: {
          tenantId,
          kind: "http",
          toolId: earlier,
          fromName: "lookup",
          toName: "lookup_2",
          reason: "import",
        },
      });
      const got = await importedAgent(bundle);
      const guards = got.settings.toolPreconditions as Record<
        string,
        { key: string }
      >;
      expect(
        Object.fromEntries(Object.entries(guards).map(([k, v]) => [k, v.key])),
      ).toEqual({ lookup_3: "cpf", lookup_2: "email" });
    });

    test("a rule naming a tool nowhere to be found keeps the block, and the other rule", async () => {
      const bundle = (await bundleNaming("lookup_x", false)) as {
        agent: { settings: Record<string, unknown> };
      };
      bundle.agent.settings.monitoring = block([
        "set_labels",
        "ferramenta_apagada",
      ]);
      const { agent: a } = await importAgent(ctx(), bundle, appDb);
      expect(ruleTools(await settingsOf(BigInt(a.id)))).toEqual([
        "set_labels",
        "ferramenta_apagada",
      ]);
    });

    test("a rule naming a native that is not a rule action keeps the block, on a name nothing answers to", async () => {
      const bundle = (await bundleNaming("lookup_x", false)) as {
        agent: { settings: Record<string, unknown> };
      };
      bundle.agent.settings.monitoring = block(["set_labels", NATIVE]);
      const { agent: a } = await importAgent(ctx(), bundle, appDb);
      const s = await settingsOf(BigInt(a.id));
      expect(ruleTools(s)).toEqual(["set_labels", `${NATIVE}_2`]);
      expect(readDecisionsConfig(s.monitoring).ok).toBe(true);
    });
  });

  describe("a playground mock saved under the old name", () => {
    test("stands in for the tool under its new name", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      const saved = { abrir_ticket: "ok" };
      const targets = await runScopedOn(appDb, ctx(), (db) =>
        renamedMockTargets(db, saved),
      );
      const mocks = mocksUnderCurrentNames(
        saved,
        targets,
        new Set(["abrir_chamado"]),
      );
      expect(mocks.abrir_chamado).toBe("ok");
    });

    test("not when a tool answers to the old name again", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      await httpRow(tenantId, "abrir_ticket");
      const saved = { abrir_ticket: "ok" };
      const targets = await runScopedOn(appDb, ctx(), (db) =>
        renamedMockTargets(db, saved),
      );
      expect(
        mocksUnderCurrentNames(
          saved,
          targets,
          new Set(["abrir_ticket", "abrir_chamado"]),
        ),
      ).toEqual({ abrir_ticket: "ok" });
    });

    test("still when the tool under the old name is not in this playground's toolset", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      await httpRow(tenantId, "abrir_ticket");
      const saved = { abrir_ticket: "ok" };
      const targets = await runScopedOn(appDb, ctx(), (db) =>
        renamedMockTargets(db, saved),
      );
      expect(
        mocksUnderCurrentNames(saved, targets, new Set(["abrir_chamado"]))
          .abrir_chamado,
      ).toBe("ok");
    });
  });
});
