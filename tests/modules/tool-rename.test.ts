import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { PrismaClient } from "@/../generated/prisma/client";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId } from "@/graph/checkpointer";
import {
  customToolIdentity,
  customToolKeying,
  loadToolIdentities,
} from "@/graph/tools/name-owners";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { createCodeTool, updateCodeTool } from "@/modules/code-tools/service";
import { readDecisionsConfig, ruleStateKey } from "@/modules/decisions/config";
import { applyDecisions } from "@/modules/decisions/run";
import {
  claimTriggerState,
  latchRules,
  writeTriggerState,
} from "@/modules/decisions/trigger-state";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentConfigHealth } from "@/modules/mcp/read";
import { agentSettingsSet } from "@/modules/mcp/write";
import { lockToolNames } from "@/modules/tool-definitions/namespace";
import {
  carryToolRenames,
  lockAgents,
  mocksUnderCurrentNames,
  renameCustomTool,
  renamedMockTargets,
  toolRenamedFrom,
} from "@/modules/tool-definitions/rename";
import {
  keepReservingNativeToolNames,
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
// grounding sources, the guards and notes. Renaming the tool, by an operator or off a name that
// became native, carries every one of them, and an import or a playground mock naming the old name
// reaches the tool under its new one. The trigger state of a rule on the tool is keyed by the tool's
// row, so a rename leaves it where it is.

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

// The key the engine keeps a one-rule agent's state under now: by the tool's row when the rule's tool
// resolves to a custom one, by the name otherwise.
async function engineKey(agentId: bigint): Promise<string> {
  const s = await settingsOf(agentId);
  const read = readDecisionsConfig(s.monitoring);
  if (!read.ok) throw new Error(read.problem);
  const rule = read.config.rules[0];
  if (!rule) throw new Error("no rule");
  const identity = await runScopedOn(appDb, ctx(), async (db) =>
    customToolIdentity(await loadToolIdentities(db, agentId), rule.action.tool),
  );
  return ruleStateKey(rule, identity);
}

// One observation of an agent on the conversation, every condition holding, run through the engine
// and the trigger state as a tick runs it: claim, decide, latch ahead of each call, write what it owes.
// Each rule's tool is a stub that writes. `nameOnly` keys the rules the way a release before this one
// did, by the tool's name alone, which is also how that release's code reads the table after a rollback.
let jobSeq = 100n;
async function observe(
  agentId: bigint,
  nameOnly = false,
  opts: {
    // The conditions hold (the default) or not.
    holds?: boolean;
    // Runs after the tick read the rules, before it claims the state.
    beforeClaim?: () => Promise<void>;
    // Runs after the tick read the rules and the state, before it decides: a rename in flight.
    afterRead?: () => Promise<void>;
    // Runs just before the latch ahead is written.
    beforeLatch?: () => Promise<void>;
    // Runs right after it: a rename, and a newer observation that supersedes this one.
    afterLatch?: () => Promise<void>;
    // The fence: false withdraws the action after its latch went out.
    stillWanted?: boolean;
  } = {},
): Promise<{ fired: number[]; held: number[] }> {
  const s = await settingsOf(agentId);
  const read = readDecisionsConfig(s.monitoring);
  if (!read.ok) throw new Error(read.problem);
  const ids = await runScopedOn(appDb, ctx(), (db) =>
    loadToolIdentities(db, agentId),
  );
  const scope = { tenantId, agentId, conversationId: convRowId };
  await opts.beforeClaim?.();
  jobSeq += 1n;
  const claim = await claimTriggerState(appDb, scope, {
    jobId: jobSeq,
    claimSeq: 1,
  });
  if (!claim) throw new Error("no claim");
  await opts.afterRead?.();
  const stubs = [...new Set(read.config.rules.map((r) => r.action.tool))].map(
    (name) =>
      new DynamicStructuredTool({
        name,
        description: name,
        schema: z.object({}).passthrough(),
        func: async () => "ok",
      }),
  );
  const report = await applyDecisions(
    read.config,
    { urgente: { type: "yes_no", probability: opts.holds === false ? 0 : 1 } },
    stubs,
    [],
    new AbortController().signal,
    async () => opts.stillWanted ?? true,
    10,
    () => null,
    false,
    claim.latched,
    {},
    async (keys) => {
      await opts.beforeLatch?.();
      const ok = await latchRules(appDb, scope, claim.generation, keys);
      await opts.afterLatch?.();
      return ok;
    },
    null,
    nameOnly ? undefined : (tool) => customToolKeying(ids, tool),
  );
  await writeTriggerState(appDb, scope, claim.generation, report.triggerState);
  return {
    fired: report.fired.map((f) => f.rule),
    held: report.held.map((h) => h.rule),
  };
}

const stateKeys = async (agentId: bigint) =>
  (
    await suDb.decisionRuleState.findMany({
      where: { agentId },
      orderBy: { ruleKey: "asc" },
    })
  ).map((r) => r.ruleKey);

// The key of the one rule `block` writes, on the custom tool row `kind:id`.
function keyOfRow(kind: "http" | "code", id: bigint): string {
  const read = readDecisionsConfig(block(["placeholder_tool"]));
  if (!read.ok) throw new Error(read.problem);
  const rule = read.config.rules[0];
  if (!rule) throw new Error("no rule");
  return ruleStateKey(rule, `${kind}:${id}`);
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

async function setRules(id: bigint, tools: string[]): Promise<void> {
  const settings = await settingsOf(id);
  await suDb.agent.update({
    where: { id },
    data: { settings: { ...settings, monitoring: block(tools) } as never },
  });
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
  await suDb.$executeRaw`DELETE FROM tenant_boot_fixes WHERE tenant_id = ${t}`;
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

    test("a name another tool was renamed off earlier moves only the references of the tool leaving it now", async () => {
      const older = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: older });
      await updateToolDefinition(
        ctx(),
        older,
        { name: "abrir_velho" } as never,
        appDb,
      );
      const newer = await httpRow(tenantId, "abrir_ticket");
      const b = await agent(tenantId, "B", settingsNaming("abrir_ticket"));
      await grant(tenantId, b, { http: newer });
      await updateToolDefinition(
        ctx(),
        newer,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      for (const [id, now] of [
        [a, "abrir_velho"],
        [b, "abrir_chamado"],
      ] as const) {
        const s = await settingsOf(id);
        expect(ruleTools(s)).toEqual([now]);
        expect(Object.keys(s.toolPreconditions as object)).toEqual([now]);
        expect(Object.keys(s.toolGuidance as object)).toEqual([now]);
        expect(
          (s.guardrails as { factualGrounding: { sourceTools: string[] } })
            .factualGrounding.sourceTools,
        ).toEqual([now, "lookup"]);
      }
    });

    test("a tool under reply_as_text leaves the references of an agent whose text choice answers to that name", async () => {
      const id = await httpRow(tenantId, "reply_as_text");
      const a = await agent(tenantId, "A", {
        ...settingsNaming("reply_as_text", { monitoring: { engine: "llm" } }),
        tts: { mode: "mirror", textChoice: true },
      });
      await grant(tenantId, a, { http: id });
      const before = await settingsOf(a);
      await updateToolDefinition(
        ctx(),
        id,
        { name: "responder_texto" } as never,
        appDb,
      );
      expect(await settingsOf(a)).toEqual(before);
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

    test("each agent that followed the tool is announced to open editors, after the rename commits, with its new version", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      const b = await agent(tenantId, "B", settingsNaming("outra"));
      const events: Record<string, unknown>[] = [];
      setPublisher((_topic, data) => {
        events.push(JSON.parse(data));
      });
      try {
        await updateToolDefinition(
          ctx(),
          id,
          { name: "abrir_chamado" } as never,
          appDb,
        );
      } finally {
        setPublisher(() => {});
      }
      const saved = await suDb.agent.findUniqueOrThrow({ where: { id: a } });
      expect(
        events.filter((e) => e.type === "agent-config").map((e) => e.agentId),
      ).toEqual([String(a)]);
      expect(events[0]?.updatedAt).toBe(saved.updatedAt.toISOString());
      expect(events.some((e) => e.agentId === String(b))).toBe(false);
    });

    test("a prompt mention is audited only where the prompt names the tool literally", async () => {
      // `_` in a LIKE pattern matches any character: `set_conversation_priority` would match this.
      const near = await suDb.agent.create({
        data: {
          tenantId,
          name: "N",
          systemPrompt: "Use setXconversationXpriority quando urgente.",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: {} as never,
        },
      });
      const exact = await suDb.agent.create({
        data: {
          tenantId,
          name: "E",
          systemPrompt: `Use ${NATIVE} quando urgente.`,
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: {} as never,
        },
      });
      await httpRow(tenantId, NATIVE);
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      const targets = (
        await suDb.auditLog.findMany({
          where: { tenantId, action: "agent.prompt_names_renamed_tool" },
          select: { target: true },
        })
      ).map((r) => r.target);
      expect(targets).toEqual([`agent:${exact.id}`]);
      expect(targets).not.toContain(`agent:${near.id}`);
    });

    test("a rule that already acted on a conversation stays acted: its key is the tool's row, which the rename leaves", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      const key = await engineKey(a);
      expect(key).toBe(keyOfRow("http", id));
      await suDb.decisionRuleState.create({
        data: { tenantId, agentId: a, conversationId: convRowId, ruleKey: key },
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
      expect(ruleTools(await settingsOf(a))).toEqual(["abrir_chamado"]);
      expect(await engineKey(a)).toBe(key);
      const states = await suDb.decisionRuleState.findMany({
        where: { agentId: a },
        select: { ruleKey: true },
      });
      expect(states.map((r) => r.ruleKey)).toEqual([key]);
      // Nothing moved, so no observation is fenced off.
      const claim = await suDb.decisionRuleClaim.findFirstOrThrow({
        where: { agentId: a },
      });
      expect(claim.generation).toBe(3n);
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

    // An agent that neither follows nor grants the row is not asked about the new name: its own
    // toolpack holding both names changes nothing the rename does.
    test("an agent the rename does not change does not block it with its own toolpack's names", async () => {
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
          enabledTools: ["calendar_create_event", "calendar_list_events"],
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
        { name: "calendar_list_events" } as never,
        appDb,
      );
      expect(await settingsOf(c)).toEqual(cBefore);
      expect(
        Object.keys((await settingsOf(d)).toolPreconditions as object),
      ).toEqual(["calendar_list_events"]);
    });

    test("a rename onto a name a toolpack of an agent answers to is refused when that agent's rule would reach the toolpack", async () => {
      const id = await httpRow(tenantId, "agendar_externo");
      const inst = await suDb.integrationInstance.create({
        data: { tenantId, catalogType: "GOOGLE_CALENDAR", name: "Agenda" },
      });
      const c = await agent(tenantId, "C", settingsNaming("agendar_externo"));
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
      const d = await agent(tenantId, "D", settingsNaming("agendar_externo"));
      await grant(tenantId, d, { http: id });
      const cBefore = await settingsOf(c);
      const dBefore = await settingsOf(d);
      // C's rule would call the calendar after the rename: refused, naming C, and nothing moves.
      await expect(
        updateToolDefinition(
          ctx(),
          id,
          { name: "calendar_create_event" } as never,
          appDb,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        translationKey: "errors.toolNameTakenForAgent",
        translationParams: { agent: "C" },
      });
      expect(await settingsOf(c)).toEqual(cBefore);
      expect(await settingsOf(d)).toEqual(dBefore);
      expect(
        (await suDb.toolDefinition.findUnique({ where: { id } }))?.name,
      ).toBe("agendar_externo");
    });

    test("a tool granted beside a toolpack is refused the toolpack's name, though it would answer there", async () => {
      const id = await httpRow(tenantId, "agendar_externo");
      const inst = await suDb.integrationInstance.create({
        data: { tenantId, catalogType: "GOOGLE_CALENDAR", name: "Agenda" },
      });
      const c = await agent(tenantId, "C", settingsNaming("agendar_externo"));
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
      await grant(tenantId, c, { http: id });
      const before = await settingsOf(c);
      // HTTP is assembled before the toolpack, so the rename would take the name from the
      // integration's action: refused, and nothing moves.
      await expect(
        updateToolDefinition(
          ctx(),
          id,
          { name: "calendar_create_event" } as never,
          appDb,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await settingsOf(c)).toEqual(before);
    });

    test("a disabled tool the agent grants beside a toolpack answering the same name leaves the guard on the toolpack", async () => {
      const id = await httpRow(tenantId, "calendar_create_event");
      await suDb.toolDefinition.update({
        where: { id },
        data: { enabled: false },
      });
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
      await grant(tenantId, c, { http: id });
      const before = await settingsOf(c);
      await updateToolDefinition(
        ctx(),
        id,
        { name: "agendar_externo" } as never,
        appDb,
      );
      expect(await settingsOf(c)).toEqual(before);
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

    test("a latch written while a rename holds the agent rows does not wait for it", async () => {
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      const scope = { tenantId, agentId: a, conversationId: convRowId };
      const tick = await claimTriggerState(appDb, scope);
      if (!tick) throw new Error("no claim");
      let latched: boolean | undefined;
      let latch: Promise<boolean> | undefined;
      const outcome = await runScopedOn(appDb, ctx(), async (db) => {
        await lockAgents(db);
        // The latch's foreign-key check on the agent row needs only KEY SHARE.
        latch = latchRules(appDb, scope, tick.generation, ["k"]).then((v) => {
          latched = v;
          return v;
        });
        return until(
          "the latch to finish or wait on the agent row",
          async () => {
            if (latched !== undefined) return "finished";
            const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query ILIKE '%decision_rule%'`;
            return (w?.n ?? 0n) > 0n ? "waited" : undefined;
          },
        );
      });
      await latch;
      expect(outcome).toBe("finished");
      expect(latched).toBe(true);
    });

    test("a settings patch over MCP that read the bag before a rename lands on top of it, not over it", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(
        tenantId,
        "A",
        settingsNaming("abrir_ticket", { monitoring: { engine: "llm" } }),
      );
      await grant(tenantId, a, { http: id });
      const principal: VerifiedToken = {
        userId: 1n,
        tenantId,
        role: "TENANT_ADMIN",
        scopes: ["mcp:read", "mcp:write"],
        clientId: "c",
        jti: "j",
      };
      let patch: Promise<{ ok?: unknown }> = Promise.resolve({});
      await suDb.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM agents WHERE id = ${a} FOR UPDATE`;
        // The patch reads the bag now and waits to write it.
        patch = agentSettingsSet(
          principal,
          {
            agent_id: String(a),
            toolGuidance: { outra: "Nova." },
            dry_run: false,
          } as never,
          { base: appDb },
        ) as Promise<{ ok?: unknown }>;
        await until("the patch to wait on the agent row", async () => {
          const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query ILIKE '%agents%'`;
          return (w?.n ?? 0n) > 0n;
        });
        // The rename's write lands first: the tool and the guard under the new name.
        const s = (await tx.agent.findUniqueOrThrow({ where: { id: a } }))
          .settings;
        await tx.agent.update({
          where: { id: a },
          data: {
            settings: carryToolRenames(
              s,
              new Map([["abrir_ticket", "abrir_chamado"]]),
            ) as never,
          },
        });
        await tx.toolDefinition.update({
          where: { id },
          data: { name: "abrir_chamado" },
        });
      });
      expect((await patch).ok).not.toBe(false);
      const s = await settingsOf(a);
      expect(Object.keys(s.toolPreconditions as object)).toEqual([
        "abrir_chamado",
      ]);
      expect((s.toolGuidance as Record<string, string>).outra).toBe("Nova.");
      expect(Object.keys(s.toolGuidance as object)).not.toContain(
        "abrir_ticket",
      );
    });

    test("a reservation a tick wrote before the rename, for an action that wrote nothing, is withdrawn after it", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      const scope = { tenantId, agentId: a, conversationId: convRowId };
      // The tick reads the rules and claims, and latches its `once` rule ahead of the call.
      const before = await engineKey(a);
      const tick = await claimTriggerState(appDb, scope);
      if (!tick) throw new Error("no claim");
      expect(await latchRules(appDb, scope, tick.generation, [before])).toBe(
        true,
      );
      // The tool is renamed while the call is out, and the call reports it wrote nothing.
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      expect(
        await writeTriggerState(appDb, scope, tick.generation, {
          release: [],
          undo: [before],
        }),
      ).toBe(true);
      // The next tick reads the rules under the new name, and the rule is free to act.
      const next = await claimTriggerState(appDb, scope);
      expect(next ? [...next.latched] : null).toEqual([]);
      expect(await engineKey(a)).toBe(before);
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
      // The state by name went with the rule to the new name, where the engine reads it.
      // With the key by the row beside it, which a tick that read the rules before the move reads.
      expect(await stateKeys(a)).toEqual(
        [keyNaming(`${NATIVE}_2`), keyOfRow("http", id)].sort(),
      );
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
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

    for (const [what, from] of [
      ["the fleet scan", 1],
      ["the tenant's reservation", 2],
    ] as const) {
      test(`${what} failing at boot is tried again until it settles, and the boot goes on`, async () => {
        const id = await httpRow(tenantId, NATIVE);
        // Every transaction from the \`from\`-th on fails while the database is "down".
        let down = true;
        let calls = 0;
        // The scan runs on the client, each tenant on the client \`runScopedOn\` extends from it.
        const flakyOf = <T extends object>(client: T): T =>
          new Proxy(client, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (typeof value !== "function") return value;
              if (prop === "$extends")
                return (...args: unknown[]) =>
                  flakyOf(value.apply(target, args));
              if (prop !== "$transaction") return value.bind(target);
              return (...args: unknown[]) => {
                calls += 1;
                if (down && calls >= from)
                  return Promise.reject(new Error("lock timeout"));
                return value.apply(target, args);
              };
            },
          });
        const flaky = flakyOf(appDb);
        const stop = await keepReservingNativeToolNames(flaky, [NATIVE], {
          first: 20,
          max: 40,
        });
        try {
          const name = async () =>
            (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } }))
              .name;
          expect(await name()).toBe(NATIVE);
          down = false;
          await until(
            "the reservation to settle",
            async () => (await name()) !== NATIVE,
          );
          expect(await name()).toBe(`${NATIVE}_2`);
        } finally {
          stop();
        }
      });
    }

    test("a tool restored under the native after the tenant was marked still moves", async () => {
      await reserveNativeToolNames(appDb, [NATIVE]);
      const id = await httpRow(tenantId, NATIVE);
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } })).name,
      ).toBe(`${NATIVE}_2`);
    });

    test("a tool restored under the native after the mark leaves the native's guards and rules where they are", async () => {
      await reserveNativeToolNames(appDb, [NATIVE]);
      // No rule: one calling a native that is not a rule action moves off it on its own.
      const a = await agent(
        tenantId,
        "A",
        settingsNaming(NATIVE, { monitoring: { engine: "llm" } }),
      );
      const before = await settingsOf(a);
      const id = await httpRow(tenantId, NATIVE);
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id } })).name,
      ).toBe(`${NATIVE}_2`);
      // Written while the native answered to the name: they are the native's, and stay on it.
      expect(await settingsOf(a)).toEqual(before);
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
          await suDb.tenantBootFix.findMany({
            where: { tenantId },
            select: { name: true },
            orderBy: { name: "asc" },
          })
        ).map((r) => r.name),
      ).toEqual(["native:future_native", `native:${NATIVE}`]);
    });

    test("the trigger state an earlier release wrote under the tool's name holds the rule, and the boot leaves it", async () => {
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
      await reserveNativeToolNames(appDb, [NATIVE]);
      expect(await stateKeys(a)).toEqual([keyNaming("abrir_ticket")]);
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
      expect(await stateKeys(a)).toEqual([keyNaming("abrir_ticket")]);
    });

    test("state under a name a recorded rename moved the tool off holds the rule with no boot at all", async () => {
      // An earlier release's migration moved `abrir` to `abrir_ticket` and left the state it had
      // written under `abrir`. The boot never runs for this tenant: it failed, or has not reached it.
      const id = await httpRow(tenantId, "abrir_ticket");
      await suDb.toolRename.create({
        data: {
          tenantId,
          kind: "http",
          toolId: id,
          fromName: "abrir",
          toName: "abrir_ticket",
          reason: "upgrade",
        },
      });
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: keyNaming("abrir"),
        },
      });
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
      // Kept by the tick's write, so the next observation holds it too.
      expect(await stateKeys(a)).toEqual([keyNaming("abrir")]);
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
    });

    test("state under a former name is released when the conditions stop holding", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await suDb.toolRename.create({
        data: {
          tenantId,
          kind: "http",
          toolId: id,
          fromName: "abrir",
          toName: "abrir_ticket",
          reason: "upgrade",
        },
      });
      const a = await agent(tenantId, "A", settingsNaming("abrir_ticket"));
      await grant(tenantId, a, { http: id });
      // The key by name an earlier release left, beside the row's own key: both are this row's.
      for (const ruleKey of [keyNaming("abrir"), keyOfRow("http", id)]) {
        await suDb.decisionRuleState.create({
          data: { tenantId, agentId: a, conversationId: convRowId, ruleKey },
        });
      }
      expect(await observe(a, false, { holds: false })).toEqual({
        fired: [],
        held: [],
      });
      expect(await stateKeys(a)).toEqual([]);
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    test("a name a tool was renamed off keeps the state of the rule that names the tool now under it", async () => {
      // `abrir` moved to `abrir_ticket`, and another tool took `abrir` since.
      const moved = await httpRow(tenantId, "abrir_ticket");
      const taker = await httpRow(tenantId, "abrir");
      await suDb.toolRename.create({
        data: {
          tenantId,
          kind: "http",
          toolId: moved,
          fromName: "abrir",
          toName: "abrir_ticket",
          reason: "upgrade",
        },
      });
      const a = await agent(tenantId, "A", {
        monitoring: block(["abrir_ticket", "abrir"]),
      });
      await grant(tenantId, a, { http: moved });
      await grant(tenantId, a, { http: taker });
      // The state under `abrir` is the rule on the tool that answers to `abrir` today.
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: keyNaming("abrir"),
        },
      });
      expect(await observe(a)).toEqual({ fired: [0], held: [1] });
    });
  });

  describe("trigger state across a rename", () => {
    test("a rename onto a name state is already kept under merges the two, and does not fail", async () => {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      // State an earlier release left under the name the tool is about to take.
      for (const ruleKey of [keyNaming("abrir"), keyNaming("abrir_ticket")]) {
        await suDb.decisionRuleState.create({
          data: { tenantId, agentId: a, conversationId: convRowId, ruleKey },
        });
      }
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      expect(await stateKeys(a)).toEqual(
        [keyNaming("abrir_ticket"), keyOfRow("http", id)].sort(),
      );
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
    });

    test("a tool that takes the old name does not inherit the latch: its rule acts", async () => {
      const first = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: first });
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      expect(await stateKeys(a)).toEqual(
        [keyOfRow("http", first), keyNaming("abrir")].sort(),
      );
      await updateToolDefinition(
        ctx(),
        first,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      // The key by name moved with the rule, and the old name holds nothing.
      expect(await stateKeys(a)).toEqual(
        [keyOfRow("http", first), keyNaming("abrir_ticket")].sort(),
      );
      // A new tool takes `abrir`, and a rule with the same conditions and action calls it.
      const taker = await httpRow(tenantId, "abrir");
      await grant(tenantId, a, { http: taker });
      await setRules(a, ["abrir_ticket", "abrir"]);
      expect(await observe(a)).toEqual({ fired: [1], held: [0] });
    });

    test("a rule moved onto a renamed tool does not take the latch of the tool that took its old name", async () => {
      const first = await httpRow(tenantId, "abrir");
      await updateToolDefinition(
        ctx(),
        first,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      const taker = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: first });
      await grant(tenantId, a, { http: taker });
      // The rule acts on the tool that took the name, which latches it by that row and that name.
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      // The operator points the rule at the renamed tool: that latch is the other row's.
      await setRules(a, ["abrir_ticket"]);
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    test("a worker of the release before, keying by name alone, does not act again after a rename", async () => {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      expect(await observe(a, true)).toEqual({ fired: [], held: [0] });
      // And what that worker latched before the rename holds the rule for this release after it.
      const b = await agent(tenantId, "B", settingsNaming("abrir_ticket"));
      await grant(tenantId, b, { http: id });
      expect(await observe(b, true)).toEqual({ fired: [0], held: [] });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      expect(await observe(b)).toEqual({ fired: [], held: [0] });
    });

    test("a worker of the release before that releases the rule by name frees it for this release", async () => {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      // The conditions stop holding on an observation of the old worker, which releases the
      // `on_start` rule by its name and keeps only the keys by name it knows.
      expect(await observe(a, true, { holds: false })).toEqual({
        fired: [],
        held: [],
      });
      expect(await stateKeys(a)).toEqual([]);
      // They hold again, and this release's rule acts.
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    test("rolled back, the release before reads the latch this one wrote, renames included", async () => {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      await reserveNativeToolNames(appDb, [NATIVE]);
      // The previous release's code, reading the table as this one left it.
      expect(await observe(a, true)).toEqual({ fired: [], held: [0] });
    });

    test("with the boot failing for the tenant, an observation repeats nothing", async () => {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      // Latched by the release before, under the name.
      expect(await observe(a, true)).toEqual({ fired: [0], held: [] });
      // No boot runs for the tenant (it failed, or has not reached it): nothing here waits on one.
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_ticket" } as never,
        appDb,
      );
      expect(await observe(a)).toEqual({ fired: [], held: [0] });
    });

    test("a rule an earlier rename migration left on a row the agent does not grant stays there, and config health names it", async () => {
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
      await reserveTenantNativeNames(appDb, tenantId, [NATIVE]);
      // The boot does not guess which row the operator meant: the rule stays on the one it names.
      expect(ruleTools(await settingsOf(b))).toEqual([`${NATIVE}_2`]);
      // The rule cannot run, and the agent's health says so, naming the tool.
      const r = await agentConfigHealth(
        {
          userId: 1n,
          tenantId,
          role: "TENANT_ADMIN",
          scopes: ["mcp:read"],
          clientId: "c",
          jti: "j",
        },
        { agent_id: String(b) },
        { base: appDb },
      );
      if (!r.ok) throw new Error(r.error);
      const issues = (
        r.data.health as {
          issues: { key: string; message: string; tab?: string }[];
        }
      ).issues.filter((i) => i.key === "decisionsRuleNotGranted");
      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toContain(`${NATIVE}_2`);
      expect(issues[0]?.tab).toBe("decisions");
      // Granted, the warning goes.
      await grant(tenantId, b, { http });
      const after = await agentConfigHealth(
        {
          userId: 1n,
          tenantId,
          role: "TENANT_ADMIN",
          scopes: ["mcp:read"],
          clientId: "c",
          jti: "j",
        },
        { agent_id: String(b) },
        { base: appDb },
      );
      if (!after.ok) throw new Error(after.error);
      expect(
        (after.data.health as { issues: { key: string }[] }).issues.map(
          (i) => i.key,
        ),
      ).not.toContain("decisionsRuleNotGranted");
    });

    // With text choice on, `reply_as_text` is the native the assembly binds: a rule on a custom tool
    // granted under that name reaches nothing it can run, and the health says so.
    test("a rule on a custom tool under reply_as_text is reported while text choice answers to it", async () => {
      const id = await httpRow(tenantId, "reply_as_text");
      const a = await agent(tenantId, "A", {
        ...settingsNaming("reply_as_text"),
        tts: { mode: "mirror", textChoice: true },
      });
      await grant(tenantId, a, { http: id });
      const r = await agentConfigHealth(
        {
          userId: 1n,
          tenantId,
          role: "TENANT_ADMIN",
          scopes: ["mcp:read"],
          clientId: "c",
          jti: "j",
        },
        { agent_id: String(a) },
        { base: appDb },
      );
      if (!r.ok) throw new Error(r.error);
      expect(
        (r.data.health as { issues: { key: string }[] }).issues.map(
          (i) => i.key,
        ),
      ).toContain("decisionsRuleNotGranted");
    });
  });

  // A tick that read the rules before a rename and writes after it: every write names the rule by its
  // row, and the key by name it adds is the one the rename left (`withCurrentNameKeys`).
  describe("a tick in flight across a rename", () => {
    async function setup() {
      const id = await httpRow(tenantId, "abrir");
      const a = await agent(tenantId, "A", settingsNaming("abrir"));
      await grant(tenantId, a, { http: id });
      const rename = () =>
        updateToolDefinition(
          ctx(),
          id,
          { name: "abrir_ticket" } as never,
          appDb,
        ).then(() => undefined);
      const pair = [keyOfRow("http", id), keyNaming("abrir_ticket")].sort();
      return { a, rename, pair };
    }

    test("latch: written under the pair the rename left, nothing under the old name", async () => {
      const { a, rename, pair } = await setup();
      expect(await observe(a, false, { beforeLatch: rename })).toEqual({
        fired: [0],
        held: [],
      });
      expect(await stateKeys(a)).toEqual(pair);
      expect(await observe(a, true)).toEqual({ fired: [], held: [0] });
    });

    test("release of an on_start rule: the moved key goes too, and the rule acts again", async () => {
      const { a, rename } = await setup();
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      expect(
        await observe(a, false, { holds: false, afterRead: rename }),
      ).toEqual({ fired: [], held: [] });
      expect(await stateKeys(a)).toEqual([]);
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    test("undo of a withdrawn action: the rule is not left held", async () => {
      const { a, rename } = await setup();
      expect(
        await observe(a, false, { beforeLatch: rename, stillWanted: false }),
      ).toEqual({ fired: [0], held: [] });
      expect(await stateKeys(a)).toEqual([]);
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    test("undo of a tick a newer one superseded: its own pair goes, moved key included", async () => {
      const { a, rename } = await setup();
      const scope = { tenantId, agentId: a, conversationId: convRowId };
      expect(
        await observe(a, false, {
          afterLatch: async () => {
            await rename();
            // A newer observation reads the state: this tick no longer owns it.
            jobSeq += 1n;
            await claimTriggerState(appDb, scope, {
              jobId: jobSeq,
              claimSeq: 1,
            });
          },
          stillWanted: false,
        }),
      ).toEqual({ fired: [0], held: [] });
      expect(await stateKeys(a)).toEqual([]);
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
    });

    // A latch the release before left by name alone, and a tick that read the rules before the
    // rename and claims the state after it: the rename leaves a key by the row the tick still knows.
    test("a latch by name alone, moved under a tick in flight: the rule stays held", async () => {
      const { a, rename } = await setup();
      await suDb.decisionRuleState.create({
        data: {
          tenantId,
          agentId: a,
          conversationId: convRowId,
          ruleKey: keyNaming("abrir"),
        },
      });
      expect(await observe(a, false, { beforeClaim: rename })).toEqual({
        fired: [],
        held: [0],
      });
    });

    test("keep: the moved key stays, so the release before still reads the latch", async () => {
      const { a, rename, pair } = await setup();
      expect(await observe(a)).toEqual({ fired: [0], held: [] });
      expect(await observe(a, false, { afterRead: rename })).toEqual({
        fired: [],
        held: [0],
      });
      expect(await stateKeys(a)).toEqual(pair);
      expect(await observe(a, true)).toEqual({ fired: [], held: [0] });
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

    // A bundle granting two HTTP tools, `a` and `b`, with a rule on each.
    async function bundleOfTwo(
      a: string,
      b: string,
      components: boolean,
    ): Promise<Record<string, unknown>> {
      const ia = await httpRow(tenantId, "fonte_a");
      const ib = await httpRow(tenantId, "fonte_b");
      const src = await agent(tenantId, "Fonte", {
        monitoring: block(["fonte_a", "fonte_b"]),
      });
      await grant(tenantId, src, { http: ia });
      await grant(tenantId, src, { http: ib });
      const exp = await exportAgent(ctx(), src, appDb, {
        includeComponents: components,
      });
      await suDb.agent.delete({ where: { id: src } });
      await suDb.toolDefinition.deleteMany({ where: { id: { in: [ia, ib] } } });
      return JSON.parse(
        JSON.stringify(exp).replaceAll("fonte_a", a).replaceAll("fonte_b", b),
      );
    }

    test("a grant whose old name leads to a tool the bundle also grants by its own name is not merged into it", async () => {
      const bundle = await bundleOfTwo("consultar", "verificar", false);
      const row = await httpRow(tenantId, "consultar");
      await updateToolDefinition(
        ctx(),
        row,
        { name: "verificar" } as never,
        appDb,
      );
      const got = await importedAgent(bundle);
      // `verificar` is granted once, by its own name, and `consultar` resolves to nothing.
      expect(got.grants).toEqual([row]);
      expect(ruleTools(got.settings)).toEqual(["consultar", "verificar"]);
    });

    test("two granted names that both lead to one renamed tool: only the first lands on it", async () => {
      const bundle = await bundleOfTwo("abrir", "abrir_ticket", false);
      const row = await httpRow(tenantId, "abrir");
      for (const name of ["abrir_ticket", "abrir_chamado"]) {
        await updateToolDefinition(ctx(), row, { name } as never, appDb);
      }
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([row]);
      expect(ruleTools(got.settings)).toEqual([
        "abrir_chamado",
        "abrir_ticket",
      ]);
    });

    test("with components, a tool under the bundled name is reused ahead of one renamed off it", async () => {
      const bundle = await bundleNaming("consultar", true);
      const moved = await httpRow(tenantId, "consultar");
      await updateToolDefinition(
        ctx(),
        moved,
        { name: "consultar_v2" } as never,
        appDb,
      );
      const now = await httpRow(tenantId, "consultar");
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([now]);
      expect(ruleTools(got.settings)).toEqual(["consultar"]);
    });

    test("with components, a bundled tool renamed here since the export lands on the renamed row", async () => {
      const bundle = await bundleNaming("consultar", true);
      const row = await httpRow(tenantId, "consultar");
      await updateToolDefinition(
        ctx(),
        row,
        { name: "consultar_v2" } as never,
        appDb,
      );
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([row]);
      expect(ruleTools(got.settings)).toEqual(["consultar_v2"]);
      expect(await suDb.toolDefinition.count({ where: { tenantId } })).toBe(1);
    });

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

    test("without components, a guard on a tool renamed here to a name a native once had stays on that tool", async () => {
      const bundle = await bundleNaming("tag_ticket", false);
      const row = await httpRow(tenantId, "tag_ticket");
      await updateToolDefinition(
        ctx(),
        row,
        { name: "assign_label" } as never,
        appDb,
      );
      const got = await importedAgent(bundle);
      expect(got.grants).toEqual([row]);
      expect(ruleTools(got.settings)).toEqual(["assign_label"]);
      expect(Object.keys(got.settings.toolPreconditions as object)).toEqual([
        "assign_label",
      ]);
    });

    test("without components, an import waits for a rename in flight and lands with it", async () => {
      const bundle = await bundleNaming("abrir", false);
      const row = await httpRow(tenantId, "abrir");
      let importing: ReturnType<typeof importedAgent> | undefined;
      await runScopedOn(appDb, ctx(), async (db) => {
        await lockToolNames(db);
        importing = importedAgent(bundle);
        await until("the import to wait on the tool names", async () => {
          const [w] = await suDb.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event = 'advisory'`;
          return (w?.n ?? 0n) > 0n;
        });
        await renameCustomTool(db, {
          kind: "http",
          id: row,
          from: "abrir",
          to: "abrir_ticket",
          reason: "console",
        });
      });
      if (!importing) throw new Error("no import");
      const got = await importing;
      expect(got.grants).toEqual([row]);
      expect(ruleTools(got.settings)).toEqual(["abrir_ticket"]);
      expect(Object.keys(got.settings.toolPreconditions as object)).toEqual([
        "abrir_ticket",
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
      expect(
        await runScopedOn(appDb, ctx(), (db) =>
          renamedMockTargets(db, { lookup: "ok" }, new Set()),
        ),
      ).toEqual(new Map());
      const bundle = await bundleNaming("lookup", false);
      const got = await importedAgent(bundle);
      expect(got.grants).not.toContain(a);
    });

    test("an old name whose older owner was deleted resolves to the live one that left it last", async () => {
      const bundle = await bundleNaming("lookup", false);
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
      await suDb.toolDefinition.delete({ where: { id: a } });
      expect(
        await runScopedOn(appDb, ctx(), (db) => toolRenamedFrom(db, "lookup")),
      ).toEqual({ kind: "http", id: b, name: "lookup_b" });
      const got = await importedAgent(bundle);
      expect(got.grants).toContain(b);
    });

    test("an old name two live tools were renamed off resolves to neither for an import, and to the last one for a mock", async () => {
      const bundle = await bundleNaming("lookup", false);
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
      // Rewrites the older rename's row in place, which puts its tuple after the newer one's in the
      // table: "last" is the latest rename by id, not the last row a scan happens to return.
      await suDb.$executeRaw`UPDATE tool_renames SET reason = reason WHERE tool_id = ${a}`;
      expect(
        await runScopedOn(appDb, ctx(), (db) => toolRenamedFrom(db, "lookup")),
      ).toBeNull();
      expect(
        await runScopedOn(appDb, ctx(), (db) =>
          renamedMockTargets(db, { lookup: "ok" }, new Set()),
        ),
      ).toEqual(
        new Map([["lookup", { kind: "http", id: b, name: "lookup_b" }]]),
      );
      const got = await importedAgent(bundle);
      expect(got.grants).not.toContain(a);
      expect(got.grants).not.toContain(b);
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
    // The mocks the playground of an agent granting nothing would run with, its toolset answering to
    // `answering`.
    async function mocksFor(
      saved: Record<string, string>,
      answering: string[],
    ): Promise<Record<string, string>> {
      const a = await agent(tenantId, "P", { monitoring: { engine: "llm" } });
      const { targets, ids } = await runScopedOn(appDb, ctx(), async (db) => {
        const ids = await loadToolIdentities(db, a);
        return {
          targets: await renamedMockTargets(db, saved, ids.granted),
          ids,
        };
      });
      return mocksUnderCurrentNames(saved, targets, ids, new Set(answering));
    }

    test("stands in for the tool under its new name", async () => {
      const id = await httpRow(tenantId, "abrir_ticket");
      await updateToolDefinition(
        ctx(),
        id,
        { name: "abrir_chamado" } as never,
        appDb,
      );
      const mocks = await mocksFor({ abrir_ticket: "ok" }, ["abrir_chamado"]);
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
      expect(
        await mocksFor({ abrir_ticket: "ok" }, [
          "abrir_ticket",
          "abrir_chamado",
        ]),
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
      expect(
        (await mocksFor({ abrir_ticket: "ok" }, ["abrir_chamado"]))
          .abrir_chamado,
      ).toBe("ok");
    });
  });
});
