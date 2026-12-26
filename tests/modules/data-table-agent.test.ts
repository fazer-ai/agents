import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { requestContext } from "@/api/lib/i18n";
import { refusalBody } from "@/api/lib/refusal";
import { loadAgentConfig } from "@/graph/prepare";
import { loadToolSelections } from "@/graph/tools/assemble";
import { buildDataTableTools } from "@/graph/tools/data-tables";
import { loadToolIdentities } from "@/graph/tools/name-owners";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  cloneAgent,
  createAgent,
  getAgentToolSelections,
  replaceAgentToolSelections,
} from "@/modules/agents/service";
import {
  type AgentExport,
  exportAgent,
  importAgent,
} from "@/modules/agents/transfer";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import { agentLookup, testLookup } from "@/modules/data-tables/lookup-run";
import {
  createDataTableRows,
  listDataTableRows,
} from "@/modules/data-tables/rows";
import {
  createDataTable,
  type DataTableCreate,
  dataTableReferences,
  deleteDataTable,
  getDataTable,
  updateDataTable,
} from "@/modules/data-tables/service";
import { lockTenantData } from "@/modules/data-tables/store";
import { dataTableDelete, dataTableQuery } from "@/modules/mcp/data-tables";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { createToolDefinition } from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";

// A table granted to an agent, against a real Postgres: the tool the agent gets, what it reads as the
// table changes under it, and the table travelling with the agent.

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
async function newTenant(): Promise<TenantContext & { tenantId: bigint }> {
  const { id } = await suDb.tenant.create({
    data: { name: "grants", slug: `dtgrants-${process.pid}-${tenants.length}` },
  });
  tenants.push(id);
  return { tenantId: id, userId: null, role: "TENANT_ADMIN" };
}

const PRICES: DataTableCreate = {
  name: "Preços",
  description: "Preço de cada produto.",
  columns: [
    { name: "Produto", type: "text", required: true },
    { name: "Preço", type: "number" },
    { name: "Margem", type: "number", agentVisible: false },
  ],
};
const ROWS = [
  { Produto: "Açaí 500ml", Preço: 18.9, Margem: 5 },
  { Produto: "Café", Preço: 7, Margem: 2 },
  { Produto: "Bolo de rolo", Preço: 1234, Margem: 100 },
];

async function refusal(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  );
  if (e instanceof AppError) return e;
  throw e ?? new Error("nothing was refused");
}

type Ctx = TenantContext & { tenantId: bigint };

async function granted(ctx: Ctx, input: DataTableCreate = PRICES) {
  const table = await createDataTable(ctx, input, appDb);
  if (input === PRICES) {
    await createDataTableRows(ctx, BigInt(table.id), ROWS, appDb);
  }
  const agent = await createAgent(ctx, { name: "Atendente" }, appDb);
  const agentId = BigInt(agent.id);
  await replaceAgentToolSelections(
    ctx,
    agentId,
    [{ source: "DATA_TABLE", dataTableId: table.id }],
    appDb,
  );
  return { tableId: BigInt(table.id), agentId };
}

async function toolsOf(ctx: Ctx, agentId: bigint) {
  const { dataTableSelections } = await runScopedOn(appDb, ctx, (db) =>
    loadToolSelections(db, agentId),
  );
  return buildDataTableTools(dataTableSelections, {
    tenantId: ctx.tenantId,
    agentId,
    base: appDb,
  });
}

// What the model reads: the tools answer with a content, or with a content and its artifact.
async function ask(tool: StructuredToolInterface | undefined, input: object) {
  if (!tool) throw new Error("the agent has no such tool");
  const out = await tool.invoke(input as never);
  return typeof out === "string" ? out : JSON.stringify(out);
}

const found = async (tool: StructuredToolInterface | undefined, f: object) =>
  JSON.parse(await ask(tool, { filters: [f] })).rows;

describe.skipIf(!dbUp)("a table granted to an agent", () => {
  test("a null in a condition is refused, and the word null is searched", async () => {
    const own = await newTenant();
    const { agentId } = await granted(own);
    const [tool] = await toolsOf(own, agentId);
    const say = (filter: object) =>
      ask(tool, {
        type: "tool_call",
        id: "call_1",
        name: "query_precos",
        args: { filters: [filter] },
      });
    for (const op of ["eq", "contains"]) {
      const said = await say({ column: "Produto", op, value: null });
      expect(said).toContain("Nothing was looked up");
      expect(said).toContain("use is_empty");
    }
    expect(await say({ column: "Produto", op: "eq", value: "null" })).toContain(
      "No row matches",
    );
    expect(
      await say({ column: "Produto", op: "is_empty", value: null }),
    ).not.toContain("Nothing was looked up");
  });

  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await newTenant();
  });
  afterAll(async () => {
    for (const id of tenants) {
      await suDb.$executeRaw`DELETE FROM audit_logs WHERE tenant_id = ${id}`;
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${id}`;
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("the tool finds by text, number and order, and never shows a hidden column", async () => {
    const { agentId } = await granted(ctx);
    const [tool] = await toolsOf(ctx, agentId);
    expect(tool?.name).toBe("query_precos");
    expect(tool?.description).not.toContain("Margem");
    expect(
      await found(tool, { column: "produto", op: "contains", value: "ACAI" }),
    ).toEqual([{ Produto: "Açaí 500ml", Preço: 18.9 }]);
    expect(
      await found(tool, { column: "Preço", op: "eq", value: "1234.00" }),
    ).toEqual([{ Produto: "Bolo de rolo", Preço: 1234 }]);
    const sorted = JSON.parse(
      await ask(tool, { order_by: "Preço", descending: true, limit: 2 }),
    );
    expect(sorted).toMatchObject({ matched: 3, next_offset: 2 });
    expect(sorted.rows.map((r: { Preço: number }) => r.Preço)).toEqual([
      1234, 18.9,
    ]);
    const hidden = await ask(tool, {
      filters: [{ column: "Margem", op: "gt", value: "1" }],
    });
    expect(hidden).toContain('no column "Margem"');
    expect(hidden).toContain("Its columns: Produto, Preço.");
  });

  test("a change made after the turn began already counts", async () => {
    const own = await newTenant();
    const { agentId, tableId } = await granted(own);
    const [tool] = await toolsOf(own, agentId);
    const change = async (patch: Parameters<typeof updateDataTable>[2]) => {
      const { schemaVersion } = await getDataTable(own, tableId, appDb);
      await updateDataTable(own, tableId, { ...patch, schemaVersion }, appDb);
    };
    const cost = { column: "Preço", op: "gt", value: "1" };
    await change({
      columns: PRICES.columns.map((c) => ({
        ...c,
        agentVisible: c.name === "Produto",
      })),
    });
    expect(await ask(tool, { filters: [cost] })).toContain('no column "Preço"');
    await change({
      columns: PRICES.columns.map((c) => ({ ...c, agentVisible: false })),
    });
    expect(await ask(tool, {})).toContain("not available right now");
    expect(
      (await refusal(testLookup(own, tableId, {}, appDb))).translationKey,
    ).toBe("errors.dataTableNothingVisible");
    await change({
      columns: PRICES.columns.map((c) => ({
        ...c,
        agentVisible: c.name === "Produto",
      })),
    });
    await change({ enabled: false });
    expect(await ask(tool, {})).toContain("not available right now");
    expect(await toolsOf(own, agentId)).toEqual([]);
    await change({ enabled: true, sensitive: true });
    // Built before the table became sensitive, it would be logged as if it were not.
    expect(await ask(tool, {})).toContain("not available right now");
    const [rebuilt] = await toolsOf(own, agentId);
    expect(await ask(rebuilt, {})).toContain("Café");
    await replaceAgentToolSelections(own, agentId, [], appDb);
    expect(await ask(rebuilt, {})).toContain("not available right now");
  });

  test("a grant counts for its own agent only", async () => {
    const { agentId, tableId } = await granted(ctx, {
      ...PRICES,
      name: "Taxas",
    });
    const other = await createAgent(ctx, { name: "Noturno" }, appDb);
    const who = { tableId, expectSensitive: false };
    expect((await agentLookup(ctx, { ...who, agentId }, {}, appDb)).ok).toBe(
      true,
    );
    expect(
      (await agentLookup(ctx, { ...who, agentId: BigInt(other.id) }, {}, appDb))
        .ok,
    ).toBe(false);
  });

  test("another account can neither grant the table nor read it", async () => {
    const { tableId } = await granted(await newTenant());
    const other = await newTenant();
    const agent = await createAgent(other, { name: "a" }, appDb);
    const grant = [
      { source: "DATA_TABLE" as const, dataTableId: String(tableId) },
    ];
    expect(
      (
        await refusal(
          replaceAgentToolSelections(other, BigInt(agent.id), grant, appDb),
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await refusal(testLookup(other, tableId, {}, appDb))).statusCode,
    ).toBe(404);
  });

  test("an agent on questions and rules has no table, and gets it back with a model", async () => {
    const own = await newTenant();
    const { agentId } = await granted(own);
    const set = (engine: string) =>
      suDb.agent.update({
        where: { id: agentId },
        data: { mode: "monitoring", settings: { monitoring: { engine } } },
      });
    const seen = () =>
      runScopedOn(appDb, own, async (db) => {
        const cfg = await loadAgentConfig(
          db,
          {
            tenantId: own.tenantId,
            instanceId: 0n,
            conversationId: 0,
            agentId,
            threadId: "t",
          },
          { ignoreMode: true, chatModelUnused: true, skipExperiment: true },
        );
        const { owners } = await loadToolIdentities(db, agentId);
        return [
          cfg?.dataTableSelections.length,
          owners.get("query_precos")?.source,
        ];
      });
    await set("decisions");
    expect(await seen()).toEqual([0, undefined]);
    await set("llm");
    expect(await seen()).toEqual([1, "table"]);
  });

  test("one grant per table, and a clone keeps it", async () => {
    const own = await newTenant();
    const { agentId, tableId } = await granted(own);
    const grant = {
      source: "DATA_TABLE" as const,
      dataTableId: String(tableId),
    };
    expect(
      (
        await refusal(
          replaceAgentToolSelections(own, agentId, [grant, grant], appDb),
        )
      ).translationKey,
    ).toBe("errors.toolGrantDuplicate");
    const clone = await cloneAgent(own, agentId, undefined, appDb);
    const { grants, catalog } = await getAgentToolSelections(
      own,
      BigInt(clone.id),
      appDb,
    );
    expect(grants).toMatchObject([grant]);
    expect(catalog.dataTables).toMatchObject([
      { toolName: "query_precos", available: true, rowCount: 3 },
    ]);
  });

  test("a table in use is deleted only when told so, and the agent loses the tool", async () => {
    const own = await newTenant();
    const { agentId, tableId } = await granted(own);
    await createAgent(
      own,
      { name: "Citador", systemPrompt: "Use query_precos sempre." },
      appDb,
    );
    expect(await dataTableReferences(own, tableId, appDb)).toMatchObject({
      agents: [{ name: "Atendente" }],
      mentions: [{ name: "Citador" }],
    });
    const inSettings = {
      handoff: { instruction: "Regras:\nquery_precos antes de responder" },
    };
    await suDb.$executeRaw`UPDATE agents SET system_prompt = '', settings = ${JSON.stringify(inSettings)}::jsonb WHERE tenant_id = ${own.tenantId} AND name = 'Citador'`;
    expect(
      (await dataTableReferences(own, tableId, appDb)).mentions,
    ).toMatchObject([{ name: "Citador" }]);
    const e = await refusal(deleteDataTable(own, tableId, appDb));
    expect([e.statusCode, e.translationKey, e.field]).toEqual([
      409,
      "errors.dataTableInUse",
      "confirmInUse",
    ]);
    const who = {
      ...own,
      scopes: ["mcp:read", "mcp:write"],
    } as unknown as VerifiedToken;
    const table_id = String(tableId);
    const deps = { base: appDb };
    expect(
      await dataTableDelete(who, { table_id, dry_run: false }, deps),
    ).toMatchObject({ ok: false });
    expect(
      await dataTableQuery(
        who,
        {
          table_id,
          filters: [{ column: "Produto", op: "eq", value: "cafe" }],
        },
        deps,
      ),
    ).toMatchObject({
      ok: true,
      data: { matched: 1, rows: [{ Produto: "Café", Preço: 7 }] },
    });
    expect(
      await dataTableDelete(
        who,
        { table_id, confirm_in_use: [String(agentId)], dry_run: false },
        deps,
      ),
    ).toMatchObject({ ok: true });
    expect(await toolsOf(own, agentId)).toEqual([]);
  });

  test("deleting a table in use is confirmed for the agents that were shown, not for one granted it since", async () => {
    const own = await newTenant();
    const { agentId, tableId } = await granted(own);
    const shown = await refusal(deleteDataTable(own, tableId, appDb));
    const first = { id: String(agentId), name: "Atendente" };
    expect(shown.agents).toEqual([first]);
    expect(refusalBody(shown, "en")).toMatchObject({
      field: "confirmInUse",
      agents: [first],
    });

    const late = await createAgent(own, { name: "Balcão" }, appDb);
    await replaceAgentToolSelections(
      own,
      BigInt(late.id),
      [{ source: "DATA_TABLE", dataTableId: String(tableId) }],
      appDb,
    );
    const again = await refusal(
      deleteDataTable(own, tableId, appDb, { confirmInUse: [agentId] }),
    );
    expect([again.statusCode, again.field]).toEqual([409, "confirmInUse"]);
    expect(again.agents).toEqual([first, { id: late.id, name: "Balcão" }]);
    expect(await toolsOf(own, BigInt(late.id))).toHaveLength(1);
    const over = await dataTableDelete(
      { ...own, scopes: ["mcp:read", "mcp:write"] } as unknown as VerifiedToken,
      {
        table_id: String(tableId),
        confirm_in_use: [first.id],
        dry_run: false,
      },
      { base: appDb },
    );
    expect(over).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        `confirm_in_use: ["${first.id}", "${late.id}"]`,
      ),
    });

    // One that was shown and no longer has the table is nothing new to agree to.
    await replaceAgentToolSelections(own, agentId, [], appDb);
    const confirmInUse = [agentId, BigInt(late.id)];
    await deleteDataTable(own, tableId, appDb, { confirmInUse });
    expect((await refusal(getDataTable(own, tableId, appDb))).statusCode).toBe(
      404,
    );
  });
});

describe.skipIf(!dbUp)("a table travelling with its agent", () => {
  async function packed(rows: boolean, input?: DataTableCreate) {
    const from = await newTenant();
    const { agentId } = await granted(from, input);
    return exportAgent(from, agentId, appDb, {
      includeComponents: true,
      includeTableRows: rows,
    });
  }
  const codes = (r: { warnings: { code: string }[] }) =>
    r.warnings.map((w) => w.code).filter((c) => c.startsWith("dataTable"));
  async function rowsAt(ctx: Ctx, agentId: string) {
    const [tool] = await toolsOf(ctx, BigInt(agentId));
    return tool ? JSON.parse(await ask(tool, {})).matched : null;
  }
  const bundled = (exp: AgentExport) => {
    const [table] = exp.components?.dataTables ?? [];
    if (!table) throw new Error("no table in the bundle");
    return table;
  };

  test("the rows go only when asked, and arrive with the hidden column still hidden", async () => {
    const bare = await packed(false);
    expect(bundled(bare)).not.toHaveProperty("rows");
    const empty = await newTenant();
    expect(
      await rowsAt(empty, (await importAgent(empty, bare, appDb)).agent.id),
    ).toBe(0);

    const full = await packed(true);
    expect(JSON.stringify(full)).not.toContain('"id"');
    const to = await newTenant();
    const preview = await importAgent(to, full, appDb, {
      dryRun: true,
    });
    expect(codes(preview)).toEqual([]);
    const done = await importAgent(to, full, appDb);
    expect(codes(done)).toEqual([]);
    expect(await rowsAt(to, done.agent.id)).toBe(3);
    const [tool] = await toolsOf(to, BigInt(done.agent.id));
    expect(tool?.description).not.toContain("Margem");
  });

  test("a secret-shaped cell is the operator's content, not a refused export", async () => {
    const from = await newTenant();
    const { agentId, tableId } = await granted(from);
    await createDataTableRows(
      from,
      tableId,
      [{ Produto: "senha: 123 api_key=abcdefabcdefabcdef" }],
      appDb,
    );
    const exp = await exportAgent(from, agentId, appDb, {
      includeComponents: true,
      includeTableRows: true,
    });
    expect(bundled(exp).rows).toHaveLength(4);
  });

  test("a table already here is reused with its own rows, and what differs is said", async () => {
    const exp = await packed(true);
    const to = await newTenant();
    const { tableId } = await granted(to);
    const again = await importAgent(to, exp, appDb);
    expect(codes(again)).toEqual(["dataTableReused"]);
    expect(await rowsAt(to, again.agent.id)).toBe(3);

    const table = bundled(exp);
    table.sensitive = true;
    table.columns = table.columns.map((c) => ({ ...c, required: false }));
    const loose = await importAgent(to, exp, appDb);
    expect(codes(loose)).toEqual([
      "dataTableReusedDiffers",
      "dataTableReusedNotSensitive",
    ]);

    table.columns.push({ name: "Estoque", type: "number" });
    const apart = await importAgent(to, exp, appDb);
    expect(codes(apart)).toEqual(["dataTableIncompatible"]);
    expect(await toolsOf(to, BigInt(apart.agent.id))).toEqual([]);
    expect((await listDataTableRows(to, tableId, {}, appDb)).total).toBe(3);
  });

  test("a table reused while it is off is named, since the agent will not read it", async () => {
    const exp = await packed(false);
    const to = await newTenant();
    const first = await importAgent(to, exp, appDb);
    const here = await suDb.dataTable.findFirstOrThrow({
      where: { tenantId: to.tenantId },
    });
    await updateDataTable(to, here.id, { enabled: false }, appDb);
    const again = await importAgent(to, exp, appDb);
    expect(codes(again)).toEqual(["dataTableReused", "dataTableReusedOff"]);
    expect(await toolsOf(to, BigInt(again.agent.id))).toEqual([]);
    expect(codes(first)).toEqual([]);

    bundled(exp).enabled = false;
    expect(codes(await importAgent(to, exp, appDb))).toEqual([
      "dataTableReused",
    ]);
  });

  test("a name taken by another table is numbered, a tool name taken by a tool stops it", async () => {
    const exp = await packed(true);
    const to = await newTenant();
    await createDataTable(to, { ...PRICES, slug: "outra" }, appDb);
    const done = await importAgent(to, exp, appDb);
    expect(done.warnings).toContainEqual({
      code: "dataTableRenamed",
      params: { name: "Preços", renamed: "Preços (2)" },
      target: { kind: "dataTable", name: "precos" },
    });
    expect(await rowsAt(to, done.agent.id)).toBe(3);

    const busy = await newTenant();
    await createToolDefinition(
      busy,
      {
        name: "update_precos",
        label: "Atualiza",
        method: "GET",
        urlTemplate: "https://example.com/x",
        allowedHosts: ["example.com"],
      } as Parameters<typeof createToolDefinition>[1],
      appDb,
    );
    const blocked = await importAgent(busy, exp, appDb);
    expect(codes(blocked)).toEqual(["dataTableToolNameTaken"]);
    expect(await toolsOf(busy, BigInt(blocked.agent.id))).toEqual([]);
  });

  test("a row that does not fit leaves the table empty, and a bad table leaves the agent", async () => {
    const exp = await packed(true);
    bundled(exp).rows?.push(["Chá", "dez", null]);
    const to = await newTenant();
    const done = await importAgent(to, exp, appDb);
    expect(done.warnings).toContainEqual({
      code: "dataTableRowsRefused",
      params: {
        name: "Preços",
        reason: expect.stringContaining('Row 4, column "Preço"'),
      },
      target: { kind: "dataTable", name: "precos" },
    });
    expect(await rowsAt(to, done.agent.id)).toBe(0);

    const table = bundled(exp);
    table.rows = Array.from({ length: DATA_TABLE_LIMITS.rows + 1 }, (_, i) => [
      `Item ${i}`,
      null,
      null,
    ]);
    const full = await newTenant();
    const over = await importAgent(full, exp, appDb);
    expect(codes(over)).toEqual(["dataTableRowsRefused"]);
    expect(await rowsAt(full, over.agent.id)).toBe(0);

    table.columns = [{ name: "Foto", type: "image" }];
    const bad = await newTenant();
    const kept = await importAgent(bad, exp, appDb);
    expect(codes(kept)).toEqual(["dataTableInvalid"]);
    expect(kept.agent.name).toContain("Atendente");
  });

  test("why a table or its rows were refused is said in the importer's language", async () => {
    const reasonAt = async (exp: AgentExport) => {
      const to = await newTenant();
      const done = await requestContext.run({ locale: "pt-BR" }, () =>
        importAgent(to, exp, appDb),
      );
      return done.warnings.find((w) => w.params?.reason)?.params?.reason;
    };
    const exp = await packed(true);
    const table = bundled(exp);
    table.rows?.push(["Chá", "dez", null]);
    expect(await reasonAt(exp)).toContain(
      'Linha 4, coluna "Preço": "dez" não é um número',
    );
    table.rows = [[null, 1, null]];
    expect(await reasonAt(exp)).toBe(
      'Linha 1: a coluna "Produto" é obrigatória.',
    );
    table.columns = [{ name: "Foto", type: "image" }];
    expect(await reasonAt(exp)).toBe(
      "O valor enviado em columns.0.type não é válido.",
    );
    table.slug = "Preços";
    expect(await reasonAt(exp)).toMatch(/^O identificador precisa/);
  });

  test("a table that comes with an agent leaves its audit line, with the rows that came", async () => {
    const to = await newTenant();
    await importAgent(to, await packed(true), appDb);
    const line = await suDb.auditLog.findFirst({
      where: { tenantId: to.tenantId, action: "data_table.create" },
    });
    expect(line?.after).toMatchObject({ slug: "precos", rowCount: 3 });
    expect(JSON.stringify(line?.after)).not.toContain("Café");
  });

  test("an import that waits out another write to the tables is busy, not broken", async () => {
    const exp = await packed(false);
    const to = await newTenant();
    const e = await runScopedOn(
      suDb,
      to,
      async (db) => {
        await lockTenantData(db);
        return refusal(importAgent(to, exp, appDb));
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    expect([e.statusCode, e.translationKey]).toEqual([
      409,
      "errors.agentImportTimedOut",
    ]);
    expect(await suDb.agent.count({ where: { tenantId: to.tenantId } })).toBe(
      0,
    );
  }, 30_000);
});
