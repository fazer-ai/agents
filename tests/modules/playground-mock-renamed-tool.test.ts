import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import { settleFlowEvents } from "@/modules/flowlog/scheduled";
import { runPlaygroundTurn } from "@/modules/playground/service";
import { updateToolDefinition } from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog } from "../utils/flowlog";

// The console keeps playground mocks by tool name in the browser. A mock saved before the tool was
// renamed still stands in for it, or the turn that was meant to be simulated calls the real endpoint.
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

const MOCK = "chamado 42 aberto (simulado)";

// Calls `abrir_chamado` once and records every tool result it is handed.
class Scripted {
  readonly answers: string[] = [];
  async invoke(): Promise<AIMessage> {
    return new AIMessage("");
  }
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(messages: BaseMessage[]): Promise<AIMessage> {
        for (const m of messages)
          if (m.getType() === "tool") self.answers.push(String(m.content));
        n += 1;
        return n === 1
          ? new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "abrir_chamado",
                  args: {},
                  id: "call_1",
                  type: "tool_call" as const,
                },
              ],
            })
          : new AIMessage("");
      },
    };
  }
}

let tenantId = 0n;
let agentId = 0n;
let toolId = 0n;

describe.skipIf(!dbUp)(
  "a playground mock saved under a tool's old name",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "mock-rename", slug: `mock-rename-${process.pid}` },
      });
      tenantId = t.id;
      const key = await suDb.vaultEntry.create({
        data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
        select: { id: true },
      });
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "Você é uma secretária prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${key.id}`,
          },
          settings: { split: { enabled: false } },
        },
        select: { id: true },
      });
      agentId = agent.id;
      const td = await suDb.toolDefinition.create({
        data: {
          tenantId,
          name: "abrir_ticket",
          label: "Abrir ticket",
          description: "Abre um chamado.",
          method: "POST",
          urlTemplate: "https://api.example.invalid/tickets",
          allowedHosts: ["api.example.invalid"],
        },
      });
      toolId = td.id;
      await suDb.agentToolSelection.create({
        data: {
          tenantId,
          agentId,
          source: "HTTP",
          toolDefinitionId: td.id,
          knowledgeBaseIds: [],
          enabledTools: [],
        },
      });
    });

    afterAll(async () => {
      await settleFlowEvents();
      if (tenantId) {
        await clearFlowLog(suDb, { tenantId });
        for (const table of [
          "llm_usage",
          "agent_threads",
          "agent_tool_selections",
          "agents",
          "tool_definitions",
          "tool_renames",
          "audit_logs",
          "vault_entries",
        ]) {
          await suDb
            .$executeRawUnsafe(
              `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
            )
            .catch(() => 0);
        }
        await suDb.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${tenantId}`,
        );
      }
    });

    test("still stands in for the tool after it is renamed", async () => {
      const ctx: TenantContext = {
        tenantId,
        userId: null,
        role: "TENANT_ADMIN",
      };
      await updateToolDefinition(
        ctx,
        toolId,
        { name: "abrir_chamado", label: "Abrir chamado" } as never,
        appDb,
      );
      const model = new Scripted();
      await runPlaygroundTurn({
        ctx,
        agentId,
        message: "abre um chamado pra mim",
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
        overrides: { toolMocks: { abrir_ticket: MOCK } },
      });
      expect(model.answers).toEqual([MOCK]);
    });

    // Runs after the rename above. The old name now belongs to a tool this agent is not granted, so
    // nothing in this playground answers to it, and the mock still belongs to the renamed tool.
    test("and still when a tool this agent is not granted takes the old name", async () => {
      const ctx: TenantContext = {
        tenantId,
        userId: null,
        role: "TENANT_ADMIN",
      };
      await suDb.toolDefinition.create({
        data: {
          tenantId,
          name: "abrir_ticket",
          label: "Outro",
          description: "Outra ferramenta.",
          method: "POST",
          urlTemplate: "https://api.example.invalid/outro",
          allowedHosts: ["api.example.invalid"],
        },
      });
      const model = new Scripted();
      await runPlaygroundTurn({
        ctx,
        agentId,
        message: "abre um chamado pra mim",
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
        overrides: { toolMocks: { abrir_ticket: MOCK } },
      });
      expect(model.answers).toEqual([MOCK]);
    });
  },
);

// The browser keeps a mock under the name the tool had when the operator saved it. A name two tools
// were renamed off belongs, for that mock, to the one that left it last: an older owner's mock was
// already taken by the tool that answered to the name after it.
let historyTenant = 0n;
let historyAgent = 0n;
let olderTool = 0n;
let newerTool = 0n;

describe.skipIf(!dbUp)(
  "a playground mock saved under a name two tools were renamed off",
  () => {
    const hctx = (): TenantContext => ({
      tenantId: historyTenant,
      userId: null,
      role: "TENANT_ADMIN",
    });
    const httpTool = async (name: string, path: string) =>
      (
        await suDb.toolDefinition.create({
          data: {
            tenantId: historyTenant,
            name,
            label: name,
            description: "Abre um chamado.",
            method: "POST",
            urlTemplate: `https://api.example.invalid/${path}`,
            allowedHosts: ["api.example.invalid"],
          },
          select: { id: true },
        })
      ).id;
    const grant = (toolDefinitionId: bigint) =>
      suDb.agentToolSelection.create({
        data: {
          tenantId: historyTenant,
          agentId: historyAgent,
          source: "HTTP",
          toolDefinitionId,
          knowledgeBaseIds: [],
          enabledTools: [],
        },
      });

    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: {
          name: "mock-rename-history",
          slug: `mock-rename-history-${process.pid}`,
        },
      });
      historyTenant = t.id;
      const key = await suDb.vaultEntry.create({
        data: {
          tenantId: historyTenant,
          name: "llm-key",
          secret: encryptJson("sk-test"),
        },
        select: { id: true },
      });
      historyAgent = (
        await suDb.agent.create({
          data: {
            tenantId: historyTenant,
            name: "Atendente",
            systemPrompt: "Você é uma secretária prestativa.",
            modelConfig: {
              provider: "openai",
              model: "gpt-4o-mini",
              credentialRef: `vault:${key.id}`,
            },
            settings: { split: { enabled: false } },
          },
          select: { id: true },
        })
      ).id;
      olderTool = await httpTool("abrir_ticket", "velho");
      await grant(olderTool);
      await updateToolDefinition(
        hctx(),
        olderTool,
        { name: "abrir_velho" } as never,
        appDb,
      );
      newerTool = await httpTool("abrir_ticket", "novo");
      await grant(newerTool);
      await updateToolDefinition(
        hctx(),
        newerTool,
        { name: "abrir_chamado" } as never,
        appDb,
      );
    });

    afterAll(async () => {
      await settleFlowEvents();
      if (historyTenant) {
        await clearFlowLog(suDb, { tenantId: historyTenant });
        for (const table of [
          "llm_usage",
          "agent_threads",
          "agent_tool_selections",
          "agents",
          "tool_definitions",
          "tool_renames",
          "audit_logs",
          "vault_entries",
        ]) {
          await suDb
            .$executeRawUnsafe(
              `DELETE FROM ${table} WHERE tenant_id = ${historyTenant}`,
            )
            .catch(() => 0);
        }
        await suDb.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${historyTenant}`,
        );
      }
    });

    test("stands in for the tool that left the name last", async () => {
      const model = new Scripted();
      await runPlaygroundTurn({
        ctx: hctx(),
        agentId: historyAgent,
        message: "abre um chamado pra mim",
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
        overrides: { toolMocks: { abrir_ticket: MOCK } },
      });
      expect(model.answers).toEqual([MOCK]);
    });

    // Runs after the case above. A third tool, granted only to another agent, takes the name and
    // leaves it last: this agent's mock is still its own tool's.
    test("and still when a tool of another agent leaves the name after it", async () => {
      const other = (
        await suDb.agent.create({
          data: {
            tenantId: historyTenant,
            name: "Outro",
            systemPrompt: "x",
            modelConfig: { provider: "openai", model: "gpt-4o-mini" },
          },
          select: { id: true },
        })
      ).id;
      const third = await httpTool("abrir_ticket", "terceiro");
      await suDb.agentToolSelection.create({
        data: {
          tenantId: historyTenant,
          agentId: other,
          source: "HTTP",
          toolDefinitionId: third,
          knowledgeBaseIds: [],
          enabledTools: [],
        },
      });
      await updateToolDefinition(
        hctx(),
        third,
        { name: "abrir_outro" } as never,
        appDb,
      );
      const model = new Scripted();
      await runPlaygroundTurn({
        ctx: hctx(),
        agentId: historyAgent,
        message: "abre um chamado pra mim",
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
        overrides: { toolMocks: { abrir_ticket: MOCK } },
      });
      expect(model.answers).toEqual([MOCK]);
    });
  },
);

afterAll(async () => {
  await su?.$disconnect();
  await app?.$disconnect();
});
