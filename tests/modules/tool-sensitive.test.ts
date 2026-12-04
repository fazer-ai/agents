import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Elysia } from "elysia";
import { PrismaClient } from "@/../generated/prisma/client";
import { codeToolsController } from "@/api/v1/code-tools.controller";
import { toolsController } from "@/api/v1/tools.controller";
import { buildHttpTools, loadToolSelections } from "@/graph/tools/assemble";
import { buildCodeTools } from "@/graph/tools/code";
import { isSensitiveTool } from "@/graph/tools/sensitive";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import {
  createCodeTool,
  getCodeTool,
  updateCodeTool,
} from "@/modules/code-tools/service";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { toolCreate, toolUpdate } from "@/modules/mcp/write-agents";
import { codeToolCreate, codeToolUpdate } from "@/modules/mcp/write-code-tools";
import {
  createToolDefinition,
  getToolDefinition,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";

// The `sensitive` switch of HTTP and code tools is stored, read back, changed and kept
// by a patch that does not name it, through the service, REST, MCP and agent export/import, and the
// turn's loader hands it to the built tool as the mark the recorders read.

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

const tenants: bigint[] = [];
let tenantId = 0n;
let otherTenant = 0n;
const ctxFor = (id: bigint): TenantContext => ({
  tenantId: id,
  userId: null,
  role: "TENANT_ADMIN",
});
const ctx = () => ctxFor(tenantId);

function principal(): VerifiedToken {
  return {
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  };
}

const httpInput = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  label: name,
  method: "GET" as const,
  urlTemplate: "https://8.8.8.8/consulta",
  allowedHosts: ["8.8.8.8"],
  ...extra,
});
const codeInput = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  label: name,
  description: "consulta",
  code: "return 1",
  ...extra,
});

describe("the REST write bodies keep the switch", () => {
  async function through(controller: Elysia, method: string, path: string) {
    const route = (
      controller.routes as unknown as {
        method: string;
        path: string;
        hooks?: { body?: unknown };
      }[]
    ).find((r) => r.method === method && r.path === path);
    // Without the route's own body schema the bare endpoint would echo anything back.
    expect(route).toBeDefined();
    expect(route?.hooks?.body).toBeDefined();
    const bare = new Elysia().post("/t", ({ body }) => body, {
      body: route?.hooks?.body as never,
    });
    const res = await bare.handle(
      new Request("http://localhost/t", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "consulta",
          label: "Consulta",
          description: "d",
          code: "return 1",
          urlTemplate: "https://8.8.8.8/x",
          allowedHosts: ["8.8.8.8"],
          sensitive: true,
        }),
      }),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { sensitive?: unknown }).sensitive;
  }

  test("create and update, HTTP and code", async () => {
    for (const [c, base] of [
      [toolsController, "/v1/tools"],
      [codeToolsController, "/v1/code-tools"],
    ] as const) {
      expect(await through(c as unknown as Elysia, "POST", `${base}/`)).toBe(
        true,
      );
      expect(
        await through(c as unknown as Elysia, "PATCH", `${base}/:id`),
      ).toBe(true);
    }
  });
});

describe.skipIf(!dbUp)("the sensitive switch, stored and read back", () => {
  beforeAll(async () => {
    for (const slug of ["sens", "sens-dst"]) {
      const t = await suDb.tenant.create({
        data: { name: slug, slug: `${slug}-${process.pid}` },
      });
      tenants.push(t.id);
    }
    [tenantId, otherTenant] = tenants as [bigint, bigint];
  });

  afterAll(async () => {
    for (const id of tenants) await suDb.tenant.delete({ where: { id } });
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("HTTP tool: on at creation, off, back on, and kept by a patch that does not name it", async () => {
    const t = await createToolDefinition(
      ctx(),
      httpInput("sens_http", { sensitive: true }),
      appDb,
    );
    const id = BigInt(t.id);
    expect((await getToolDefinition(ctx(), id, appDb)).sensitive).toBe(true);
    await updateToolDefinition(ctx(), id, { sensitive: false }, appDb);
    expect((await getToolDefinition(ctx(), id, appDb)).sensitive).toBe(false);
    await updateToolDefinition(ctx(), id, { sensitive: true }, appDb);
    await updateToolDefinition(ctx(), id, { description: "outra" }, appDb);
    expect((await getToolDefinition(ctx(), id, appDb)).sensitive).toBe(true);
    const plain = await createToolDefinition(
      ctx(),
      httpInput("plain_http"),
      appDb,
    );
    expect(plain.sensitive).toBe(false);
  });

  test("code tool: on at creation, off, back on, and kept by a patch that does not name it", async () => {
    const { tool } = await createCodeTool(
      ctx(),
      codeInput("sens_code", { sensitive: true }),
      appDb,
    );
    const id = BigInt(tool.id);
    expect((await getCodeTool(ctx(), id, appDb)).sensitive).toBe(true);
    await updateCodeTool(ctx(), id, { sensitive: false }, appDb);
    expect((await getCodeTool(ctx(), id, appDb)).sensitive).toBe(false);
    await updateCodeTool(ctx(), id, { sensitive: true }, appDb);
    await updateCodeTool(ctx(), id, { description: "outra" }, appDb);
    expect((await getCodeTool(ctx(), id, appDb)).sensitive).toBe(true);
  });

  test("MCP: tool_create and tool_update set and clear it, and a patch without it keeps it", async () => {
    const created = await toolCreate(
      principal(),
      {
        name: "mcp_sens",
        url_template: "https://8.8.8.8/x",
        allowed_hosts: ["8.8.8.8"],
        sensitive: true,
        dry_run: false,
      },
      { base: appDb },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = (created.data.tool as { id: string }).id;
    const read = async () =>
      (await suDb.toolDefinition.findUnique({ where: { id: BigInt(id) } }))
        ?.sensitive;
    expect(await read()).toBe(true);
    await toolUpdate(
      principal(),
      { tool_id: id, sensitive: false, dry_run: false },
      { base: appDb },
    );
    expect(await read()).toBe(false);
    await toolUpdate(
      principal(),
      { tool_id: id, sensitive: true, dry_run: false },
      { base: appDb },
    );
    await toolUpdate(
      principal(),
      { tool_id: id, description: "outra", dry_run: false },
      { base: appDb },
    );
    expect(await read()).toBe(true);
  });

  test("MCP: code_tool_create and code_tool_update set and clear it, and a patch without it keeps it", async () => {
    const created = await codeToolCreate(
      principal(),
      {
        name: "mcp_sens_code",
        description: "consulta",
        code: "return 1",
        sensitive: true,
        dry_run: false,
      },
      { base: appDb },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = (created.data.tool as { id: string }).id;
    const read = async () =>
      (await suDb.codeToolDefinition.findUnique({ where: { id: BigInt(id) } }))
        ?.sensitive;
    expect(await read()).toBe(true);
    await codeToolUpdate(
      principal(),
      { code_tool_id: id, sensitive: false, dry_run: false },
      { base: appDb },
    );
    expect(await read()).toBe(false);
    await codeToolUpdate(
      principal(),
      { code_tool_id: id, sensitive: true, dry_run: false },
      { base: appDb },
    );
    await codeToolUpdate(
      principal(),
      { code_tool_id: id, description: "outra", dry_run: false },
      { base: appDb },
    );
    expect(await read()).toBe(true);
  });

  test("the turn's loader marks the built tool, and only the one switched on", async () => {
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "sens-loader",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
      },
    });
    const on = await createToolDefinition(
      ctx(),
      httpInput("ld_http_on", { sensitive: true }),
      appDb,
    );
    const off = await createToolDefinition(
      ctx(),
      httpInput("ld_http_off"),
      appDb,
    );
    const code = await createCodeTool(
      ctx(),
      codeInput("ld_code_on", { sensitive: true }),
      appDb,
    );
    for (const data of [
      { source: "HTTP" as const, toolDefinitionId: BigInt(on.id) },
      { source: "HTTP" as const, toolDefinitionId: BigInt(off.id) },
      { source: "CODE" as const, codeToolDefinitionId: BigInt(code.tool.id) },
    ]) {
      await suDb.agentToolSelection.create({
        data: {
          agentId: agent.id,
          tenantId,
          knowledgeBaseIds: [],
          enabledTools: [],
          ...data,
        },
      });
    }
    const sel = await runScopedOn(appDb, ctx(), (db) =>
      loadToolSelections(db, agent.id),
    );
    const built = [
      ...buildHttpTools(sel.httpToolDefs, {
        resolveCredential: async () => null,
      }),
      ...buildCodeTools(sel.codeToolDefs),
    ];
    expect(
      Object.fromEntries(built.map((t) => [t.name, isSensitiveTool(t)])),
    ).toEqual({ ld_http_on: true, ld_http_off: false, ld_code_on: true });
  });

  test("export carries it per tool, and import keeps it", async () => {
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "sens-transfer",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
      },
    });
    const grants: Record<string, unknown>[] = [];
    for (const [name, sensitive] of [
      ["tr_http_on", true],
      ["tr_http_off", false],
    ] as const) {
      const t = await createToolDefinition(
        ctx(),
        httpInput(name, { sensitive }),
        appDb,
      );
      grants.push({ source: "HTTP", toolDefinitionId: BigInt(t.id) });
    }
    for (const [name, sensitive] of [
      ["tr_code_on", true],
      ["tr_code_off", false],
    ] as const) {
      const { tool } = await createCodeTool(
        ctx(),
        codeInput(name, { sensitive }),
        appDb,
      );
      grants.push({ source: "CODE", codeToolDefinitionId: BigInt(tool.id) });
    }
    for (const g of grants) {
      await suDb.agentToolSelection.create({
        data: {
          agentId: agent.id,
          tenantId,
          knowledgeBaseIds: [],
          enabledTools: [],
          ...(g as { source: "HTTP" | "CODE" }),
        },
      });
    }
    const payload = await exportAgent(ctx(), agent.id, appDb, {
      includeComponents: true,
    });
    await importAgent(ctxFor(otherTenant), payload, appDb);
    const http = await suDb.toolDefinition.findMany({
      where: { tenantId: otherTenant, name: { startsWith: "tr_" } },
      select: { name: true, sensitive: true },
    });
    const code = await suDb.codeToolDefinition.findMany({
      where: { tenantId: otherTenant, name: { startsWith: "tr_" } },
      select: { name: true, sensitive: true },
    });
    expect(
      Object.fromEntries([...http, ...code].map((r) => [r.name, r.sensitive])),
    ).toEqual({
      tr_http_on: true,
      tr_http_off: false,
      tr_code_on: true,
      tr_code_off: false,
    });

    // The bug it catches: an import binding the agent to an existing tool that records what the
    // bundle marked sensitive, reported as an ordinary reuse. The shared rows are left as they are.
    await suDb.toolDefinition.updateMany({
      where: { tenantId: otherTenant, name: "tr_http_on" },
      data: { sensitive: false },
    });
    await suDb.codeToolDefinition.updateMany({
      where: { tenantId: otherTenant, name: "tr_code_on" },
      data: { sensitive: false },
    });
    const again = await importAgent(ctxFor(otherTenant), payload, appDb);
    const downgrades = again.warnings
      .filter((w) => w.code.endsWith("ReusedNotSensitive"))
      .map((w) => [w.code, w.params?.name]);
    expect(downgrades).toEqual([
      ["httpToolReusedNotSensitive", "tr_http_on"],
      ["codeToolReusedNotSensitive", "tr_code_on"],
    ]);
    expect(
      (
        await suDb.toolDefinition.findFirst({
          where: { tenantId: otherTenant, name: "tr_http_on" },
          select: { sensitive: true },
        })
      )?.sensitive,
    ).toBe(false);
    // A reuse of a row that is sensitive too is an ordinary reuse.
    await suDb.toolDefinition.updateMany({
      where: { tenantId: otherTenant, name: "tr_http_on" },
      data: { sensitive: true },
    });
    await suDb.codeToolDefinition.updateMany({
      where: { tenantId: otherTenant, name: "tr_code_on" },
      data: { sensitive: true },
    });
    const third = await importAgent(ctxFor(otherTenant), payload, appDb);
    expect(
      third.warnings.filter((w) => w.code.endsWith("ReusedNotSensitive")),
    ).toEqual([]);
  });

  // A reused tool the bundle marks sensitive is read by the row the reuse already resolved: the
  // import reads the tenant's tool list as many times as it would for the same bundle unmarked, on a
  // path that runs under the tool-namespace lock.
  test("checking a reused sensitive tool reads no extra tool list", async () => {
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "sens-reads",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
      },
    });
    for (let i = 0; i < 3; i++) {
      const t = await createToolDefinition(
        ctx(),
        httpInput(`rd_http_${i}`, { sensitive: true }),
        appDb,
      );
      const { tool } = await createCodeTool(
        ctx(),
        codeInput(`rd_code_${i}`, { sensitive: true }),
        appDb,
      );
      for (const g of [
        { source: "HTTP" as const, toolDefinitionId: BigInt(t.id) },
        { source: "CODE" as const, codeToolDefinitionId: BigInt(tool.id) },
      ]) {
        await suDb.agentToolSelection.create({
          data: {
            agentId: agent.id,
            tenantId,
            knowledgeBaseIds: [],
            enabledTools: [],
            ...g,
          },
        });
      }
    }
    const marked = await exportAgent(ctx(), agent.id, appDb, {
      includeComponents: true,
    });
    // The destination holds every tool already, recording values.
    await importAgent(ctxFor(otherTenant), marked, appDb);
    await suDb.toolDefinition.updateMany({
      where: { tenantId: otherTenant, name: { startsWith: "rd_" } },
      data: { sensitive: false },
    });
    await suDb.codeToolDefinition.updateMany({
      where: { tenantId: otherTenant, name: { startsWith: "rd_" } },
      data: { sensitive: false },
    });
    const unmarked = JSON.parse(
      JSON.stringify(marked).replaceAll(
        '"sensitive":true',
        '"sensitive":false',
      ),
    ) as typeof marked;

    let listReads = 0;
    const counting = appDb.$extends({
      query: {
        toolDefinition: {
          findMany: ({ args, query }) => {
            listReads++;
            return query(args);
          },
        },
        codeToolDefinition: {
          findMany: ({ args, query }) => {
            listReads++;
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const readsFor = async (bundle: typeof marked) => {
      listReads = 0;
      const res = await importAgent(ctxFor(otherTenant), bundle, counting);
      return { reads: listReads, warnings: res.warnings };
    };
    const a = await readsFor(marked);
    const b = await readsFor(unmarked);
    expect(
      a.warnings.filter((w) => w.code.endsWith("ReusedNotSensitive")),
    ).toHaveLength(6);
    expect(
      b.warnings.filter((w) => w.code.endsWith("ReusedNotSensitive")),
    ).toEqual([]);
    expect(a.reads).toBeGreaterThan(0);
    expect(a.reads).toBe(b.reads);
  });
});
