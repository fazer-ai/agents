import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { problemsIn, refusalBody } from "@/api/lib/refusal";
import { AppError } from "@/lib/errors";
import { isForeignKeyViolation } from "@/lib/pg-error";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { createCodeTool } from "@/modules/code-tools/service";
import {
  type CsvImport,
  exportDataTableCsv,
  importDataTableCsv,
  previewDataTableCsv,
} from "@/modules/data-tables/csv-transfer";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import {
  createDataTableRows,
  deleteDataTableRows,
  listDataTableRows,
  updateDataTableRow,
} from "@/modules/data-tables/rows";
import {
  createDataTable,
  type DataTableCreate,
  type DataTableDto,
  deleteDataTable,
  getDataTable,
  listDataTables,
  updateDataTable,
} from "@/modules/data-tables/service";
import { lockTenantData, orBusy } from "@/modules/data-tables/store";
import {
  dataTableCreate,
  dataTableDelete,
  dataTableExport,
  dataTableImport,
  dataTableList,
  dataTableRowsAdd,
  dataTableRowsDelete,
  dataTableRowsList,
  dataTableRowUpdate,
  dataTableUpdate,
} from "@/modules/mcp/data-tables";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { previewBase } from "@/modules/mcp/preview-base";
import { createToolDefinition } from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { waitUntilBlocked } from "@/tests/utils/pg-waits";

// The data tables an operator keeps, against a real Postgres: the rows as stored, the limits counted
// by the database, the locks that make two writers count each other, and the tenant's fence.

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
async function newTenant(): Promise<TenantContext> {
  const { id } = await suDb.tenant.create({
    data: { name: "tables", slug: `tables-${process.pid}-${tenants.length}` },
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
    { name: "Ativo", type: "boolean" },
    { name: "Validade", type: "date" },
    { name: "Situação", type: "option", options: ["Disponível", "Esgotado"] },
  ],
};

async function refusal(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  );
  if (e instanceof AppError) return e;
  throw e ?? new Error("nothing was refused");
}

const idOf = (t: { id: string }) => BigInt(t.id);

// Rows straight into the table, for the limits that take thousands of them.
async function seedRows(table: DataTableDto, count: number, data: object) {
  await suDb.$executeRaw`
    INSERT INTO data_table_rows (tenant_id, data_table_id, data, updated_at)
    SELECT t.tenant_id, t.id, ${JSON.stringify(data)}::jsonb, now()
      FROM data_tables t, generate_series(1, ${count}) WHERE t.id = ${idOf(table)}`;
}

describe.skipIf(!dbUp)("data tables", () => {
  let ctx: TenantContext;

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

  test("rows are written by column name, read back typed, and found whatever the accents", async () => {
    const table = await createDataTable(ctx, PRICES, appDb);
    expect(table).toMatchObject({ slug: "precos", rowCount: 0, revision: 1 });

    const rows = await createDataTableRows(
      ctx,
      idOf(table),
      [
        {
          produto: " Açaí 500ml ",
          Preço: "18.90",
          Ativo: "sim",
          Validade: "2027-01-31",
          Situação: "disponivel",
        },
        { Produto: "Café", Preço: 7 },
        { Produto: "Bolo", Preço: 100 },
      ],
      appDb,
    );
    expect(rows[0]?.values).toEqual({
      Produto: "Açaí 500ml",
      Preço: 18.9,
      Ativo: true,
      Validade: "2027-01-31",
      Situação: "Disponível",
    });
    expect(rows[1]?.values).toMatchObject({ Ativo: null, Situação: null });

    const found = await listDataTableRows(
      ctx,
      idOf(table),
      { search: "ACAI" },
      appDb,
    );
    expect(found).toMatchObject({ total: 3, matched: 1, revision: 2 });
    expect(found.rows[0]?.values.Produto).toBe("Açaí 500ml");

    const byPrice = await listDataTableRows(
      ctx,
      idOf(table),
      { orderBy: "preco", descending: true, limit: 2 },
      appDb,
    );
    expect(byPrice.rows.map((r) => r.values.Preço)).toEqual([100, 18.9]);
    expect(byPrice.matched).toBe(3);
  });

  test("one bad row refuses the batch, naming the row and the column", async () => {
    const [table] = await listDataTables(ctx, appDb);
    const id = idOf(table as DataTableDto);
    const before = await getDataTable(ctx, id, appDb);
    const refused = await refusal(
      createDataTableRows(
        ctx,
        id,
        [{ Produto: "ok" }, { Produto: "ruim", Preço: "grátis" }],
        appDb,
      ),
    );
    expect(refused.translationParams).toMatchObject({
      row: 2,
      column: "Preço",
    });
    const missing = await refusal(
      createDataTableRows(ctx, id, [{ Preço: 1 }], appDb),
    );
    expect(missing.translationKey).toBe("errors.dataTableCellRequired");
    const unknown = await refusal(
      createDataTableRows(ctx, id, [{ Produto: "x", Cor: "azul" }], appDb),
    );
    expect(unknown.translationKey).toBe("errors.dataTableUnknownColumn");
    expect(await getDataTable(ctx, id, appDb)).toEqual(before);
  });

  test("an edit against a version somebody else moved is refused", async () => {
    const [table] = await listDataTables(ctx, appDb);
    const id = idOf(table as DataTableDto);
    const [row] = await createDataTableRows(
      ctx,
      id,
      [{ Produto: "Suco", Preço: 9 }],
      appDb,
    );
    if (!row) throw new Error("no row");
    const edited = await updateDataTableRow(
      ctx,
      id,
      BigInt(row.id),
      { version: row.version, values: { Preço: 10 } },
      appDb,
    );
    expect(edited).toMatchObject({
      version: row.version + 1,
      values: { Produto: "Suco", Preço: 10 },
    });
    const stale = await refusal(
      updateDataTableRow(
        ctx,
        id,
        BigInt(row.id),
        { version: row.version, values: { Preço: 11 } },
        appDb,
      ),
    );
    expect(stale).toMatchObject({ statusCode: 409, field: "version" });
  });

  test("every write that changes a cell moves the revision a loss is accepted at", async () => {
    const own = await newTenant();
    const id = idOf(await createDataTable(own, PRICES, appDb));
    const seen = [(await getDataTable(own, id, appDb)).revision];
    const moved = async () => {
      const { revision } = await getDataTable(own, id, appDb);
      expect(revision).toBeGreaterThan(seen.at(-1) as number);
      seen.push(revision);
      return revision;
    };
    const [row] = await createDataTableRows(own, id, [{ Produto: "a" }], appDb);
    if (!row) throw new Error("no row");
    await moved();
    const rowId = BigInt(row.id);
    const edit = { version: row.version, values: { Preço: 1 } };
    await updateDataTableRow(own, id, rowId, edit, appDb);
    await moved();
    await deleteDataTableRows(own, id, [rowId], appDb);
    let revision = await moved();
    for (const [mode, csv] of [
      ["append", "Produto,Preço\nb,1"],
      ["update", "Produto,Preço\nb,2"],
      ["update", "Produto,Preço\nc,3"],
      ["replace", "Produto,Preço\nd,4"],
    ] as const) {
      await importDataTableCsv(
        own,
        id,
        {
          csv,
          mode,
          revision,
          ...(mode === "update" ? { keyColumn: "Produto" } : {}),
        },
        appDb,
      );
      revision = await moved();
    }
  });

  test("a row written by column id follows a rename, and never lands in another column", async () => {
    const own = await newTenant();
    const table = await createDataTable(
      own,
      {
        name: "Fretes",
        columns: [
          { name: "A", type: "text" },
          { name: "B", type: "text" },
        ],
      },
      appDb,
    );
    const id = idOf(table);
    const [a, b] = table.columns;
    if (!a || !b) throw new Error("no columns");
    const byId = { keys: "id" as const };
    const [row] = await createDataTableRows(
      own,
      id,
      [{ [a.id]: "1.234", [b.id]: "sim" }],
      appDb,
      byId,
    );
    if (!row) throw new Error("no row");
    expect(row.values).toEqual({ A: "1.234", B: "sim" });

    // The names trade places: by name, the edit would go to the other column.
    await updateDataTable(
      own,
      id,
      {
        schemaVersion: 1,
        columns: [
          { ...a, name: "B" },
          { ...b, name: "A" },
        ],
      },
      appDb,
    );
    const edit = (values: Record<string, unknown>, version = row.version) =>
      updateDataTableRow(
        own,
        id,
        BigInt(row.id),
        { ...byId, version, values },
        appDb,
      );
    const edited = await edit({ [a.id]: "x" });
    expect(edited.values).toEqual({ B: "x", A: "sim" });

    // One id the table does not have keeps the whole write out, and is named.
    for (const wrong of ["B", "cgone00"]) {
      const refused = await refusal(
        edit({ [b.id]: "y", [wrong]: "z" }, edited.version),
      );
      expect(refused).toMatchObject({
        statusCode: 422,
        field: "values",
        translationKey: "errors.dataTableUnknownColumnId",
      });
      expect(refused.message).toContain(`"${wrong}"`);
    }
    const batch = await refusal(
      createDataTableRows(
        own,
        id,
        [{ [a.id]: "k" }, { cgone00: 1 }],
        appDb,
        byId,
      ),
    );
    expect(batch.translationKey).toBe("errors.dataTableUnknownColumnId");
    const page = await listDataTableRows(own, id, {}, appDb);
    expect(page.rows.map((r) => r.values)).toEqual([edited.values]);
  });

  test("text typed for a column that became a number or a yes or no is not converted by id", async () => {
    const own = await newTenant();
    const table = await createDataTable(
      own,
      {
        name: "Tipos",
        columns: [
          { name: "Valor", type: "number" },
          { name: "Ativo", type: "boolean" },
          { name: "Nota", type: "text" },
        ],
      },
      appDb,
    );
    const id = idOf(table);
    const [valor, ativo, nota] = table.columns.map((c) => c.id) as [
      string,
      string,
      string,
    ];
    const add = (values: Record<string, unknown>) =>
      createDataTableRows(own, id, [values], appDb, { keys: "id" });
    for (const values of [
      { [valor]: "1.234" },
      { [ativo]: "sim" },
      { [nota]: 1.234 },
    ]) {
      expect(await refusal(add(values))).toMatchObject({
        statusCode: 422,
        translationKey: "errors.dataTableInvalidCell",
      });
    }
    const [row] = await add({ [valor]: 1.234, [ativo]: false, [nota]: null });
    expect(row?.values).toEqual({ Valor: 1.234, Ativo: false, Nota: null });
    const [named] = await createDataTableRows(own, id, [{ Valor: "2" }], appDb);
    expect(named?.values.Valor).toBe(2);
  });

  test("the columns move with their rows, and only against the version they were read at", async () => {
    const table = await createDataTable(
      ctx,
      {
        name: "Fretes",
        columns: [
          { name: "Bairro", type: "text" },
          { name: "Valor", type: "text" },
        ],
      },
      appDb,
    );
    const id = idOf(table);
    await createDataTableRows(
      ctx,
      id,
      [{ Bairro: "Centro", Valor: "10.50" }, { Bairro: "Sul" }],
      appDb,
    );
    const [bairro, valor] = table.columns;
    if (!bairro || !valor) throw new Error("no columns");
    const moved = await updateDataTable(
      ctx,
      id,
      {
        schemaVersion: table.schemaVersion,
        columns: [
          { ...bairro, name: "Região" },
          { ...valor, type: "number" },
        ],
      },
      appDb,
    );
    expect(moved).toMatchObject({ slug: "fretes", schemaVersion: 2 });
    const page = await listDataTableRows(ctx, id, {}, appDb);
    expect(page.rows.map((r) => r.values)).toEqual([
      { Região: "Centro", Valor: 10.5 },
      { Região: "Sul", Valor: null },
    ]);

    const stale = await refusal(
      updateDataTable(
        ctx,
        id,
        { schemaVersion: table.schemaVersion, columns: table.columns },
        appDb,
      ),
    );
    expect(stale.translationKey).toBe("errors.dataTableSchemaMoved");

    const [region] = moved.columns;
    if (!region) throw new Error("no column");
    const drop = { schemaVersion: 2, columns: [region] };
    const loss = await refusal(updateDataTable(ctx, id, drop, appDb));
    expect(loss).toMatchObject({
      statusCode: 409,
      field: "confirmDataLoss",
      revision: moved.revision,
      translationParams: { columns: '"Valor" (1)' },
    });
    expect(refusalBody(loss, "en")).toMatchObject({
      field: "confirmDataLoss",
      revision: moved.revision,
    });
    const blind = await refusal(
      updateDataTable(ctx, id, { ...drop, confirmDataLoss: true }, appDb),
    );
    expect(blind).toMatchObject({ statusCode: 422, field: "revision" });

    // A cell filled after the warning was not in it.
    const sul = page.rows[1] as { id: string; version: number };
    const filled = await updateDataTableRow(
      ctx,
      id,
      BigInt(sul.id),
      { version: sul.version, values: { Valor: 7 } },
      appDb,
    );
    const shown = { ...drop, confirmDataLoss: true, revision: loss.revision };
    const again = await refusal(updateDataTable(ctx, id, shown, appDb));
    expect(again).toMatchObject({
      field: "confirmDataLoss",
      translationParams: { columns: '"Valor" (2)' },
    });
    expect(
      (await listDataTableRows(ctx, id, {}, appDb)).rows[1]?.values,
    ).toEqual(filled.values);
    await updateDataTable(
      ctx,
      id,
      { ...shown, revision: again.revision },
      appDb,
    );
    const after = await listDataTableRows(ctx, id, {}, appDb);
    expect(after.rows.map((r) => r.values)).toEqual([
      { Região: "Centro" },
      { Região: "Sul" },
    ]);
  });

  test("a table takes a slug no tool answers to, and holds its three names from then on", async () => {
    const own = await newTenant();
    const http = (name: string) => ({
      name,
      label: name,
      urlTemplate: "https://8.8.8.8/x",
      allowedHosts: ["8.8.8.8"],
    });
    const code = (name: string) => ({
      name,
      label: name,
      description: "d",
      code: "return 1",
    });
    const columns = [{ name: "a", type: "text" as const }];
    await createToolDefinition(own, http("Query_Estoque"), appDb);

    const table = await createDataTable(
      own,
      { name: "Estoque", columns },
      appDb,
    );
    expect(table.slug).toBe("estoque_2");
    // `update_contact` is a built-in, so this name cannot give the slug `contact`.
    expect(
      (await createDataTable(own, { name: "Contact", columns }, appDb)).slug,
    ).toBe("contact_2");
    const explicit = await refusal(
      createDataTable(own, { name: "Outra", slug: "estoque", columns }, appDb),
    );
    expect(explicit).toMatchObject({ statusCode: 409, field: "slug" });

    for (const name of ["query_estoque_2", "Insert_Estoque_2"]) {
      const tool = await refusal(createToolDefinition(own, http(name), appDb));
      expect(tool.translationKey).toBe("errors.toolNameTaken");
      const body = await refusal(createCodeTool(own, code(name), appDb));
      expect(body.translationKey).toBe("errors.codeToolNameTaken");
    }
    // The prefix alone reserves nothing.
    await createCodeTool(own, code("query_pedidos"), appDb);

    await deleteDataTable(own, idOf(table), appDb);
    await createCodeTool(own, code("query_estoque_2"), appDb);
  });

  test("two tables of one name are refused", async () => {
    const taken = await refusal(createDataTable(ctx, PRICES, appDb));
    expect(taken).toMatchObject({ statusCode: 409, field: "name" });
  });

  test("a write the database cancels for its time is busy, not broken", async () => {
    const e = await refusal(
      orBusy(
        runScopedOn(appDb, ctx, (db) => db.$executeRaw`SELECT pg_sleep(10)`, {
          timeout: 400,
          maxWait: 5_000,
        }),
      ),
    );
    expect([e.statusCode, e.translationKey]).toEqual([
      409,
      "errors.dataTableBusy",
    ]);
  });

  test("a full table refuses the row that does not fit, with both numbers", async () => {
    const own = await newTenant();
    const table = await createDataTable(own, PRICES, appDb);
    await seedRows(table, DATA_TABLE_LIMITS.rows - 1, {});
    await createDataTableRows(own, idOf(table), [{ Produto: "a" }], appDb);
    const full = await refusal(
      createDataTableRows(own, idOf(table), [{ Produto: "b" }], appDb),
    );
    expect(full).toMatchObject({
      statusCode: 409,
      translationKey: "errors.dataTableTooManyRows",
      translationParams: { rows: 5001, max: 5000 },
    });
    expect((await getDataTable(own, idOf(table), appDb)).rowCount).toBe(5000);
  });

  test("a row past 4 KB and a table past 4 MB are refused", async () => {
    const own = await newTenant();
    const columns = Array.from({ length: 5 }, (_, i) => ({
      name: `t${i}`,
      type: "text" as const,
    }));
    const table = await createDataTable(
      own,
      { name: "Grande", columns },
      appDb,
    );
    const id = idOf(table);
    const cells = (n: number) =>
      Object.fromEntries(columns.map((c) => [c.name, "x".repeat(n)]));
    const wide = await refusal(
      createDataTableRows(own, id, [cells(1000)], appDb),
    );
    expect(wide.translationKey).toBe("errors.dataTableRowTooBig");

    const [first] = table.columns;
    if (!first) throw new Error("no column");
    await seedRows(table, 1048, { [first.id]: "x".repeat(4000) });
    const heavy = await refusal(
      createDataTableRows(own, id, [cells(1)], appDb),
    );
    expect(heavy.translationKey).toBe("errors.dataTableTooBig");
  });

  test("the workspace's rows are counted across its tables", async () => {
    const own = await newTenant();
    const columns = [{ name: "a", type: "text" as const }];
    const tables: DataTableDto[] = [];
    for (let i = 0; i < 11; i++) {
      tables.push(
        await createDataTable(own, { name: `T${i}`, columns }, appDb),
      );
    }
    for (const t of tables.slice(1)) await seedRows(t, 5000, {});
    const last = tables[0] as DataTableDto;
    const over = await refusal(
      createDataTableRows(own, idOf(last), [{ a: "1" }], appDb),
    );
    expect(over).toMatchObject({
      translationKey: "errors.dataTableTenantRows",
      translationParams: { rows: 50_001, max: 50_000 },
    });
  });

  test("two tables created at once cannot both take the last place", async () => {
    const own = await newTenant();
    const tenantId = own.tenantId as bigint;
    const insert = (db: typeof suDb, from: number, to: number) =>
      db.$executeRaw`
        INSERT INTO data_tables (tenant_id, name, slug, updated_at)
        SELECT ${tenantId}, 'n' || i, 's' || i, now()
          FROM generate_series(${from}::int, ${to}::int) i`;
    await insert(suDb, 1, DATA_TABLE_LIMITS.tablesPerTenant - 1);

    let creating: Promise<unknown> | undefined;
    await runScopedOn(suDb, own, async (db) => {
      await lockTenantData(db);
      await insert(db as unknown as typeof suDb, 50, 50);
      const [me] = await db.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid()::int AS pid`;
      creating = createDataTable(own, PRICES, appDb);
      creating.catch(() => {});
      expect(
        await waitUntilBlocked(suDb, me?.pid ?? -1, 1),
      ).toBeGreaterThanOrEqual(0);
    });
    const over = await refusal(creating as Promise<unknown>);
    expect(over).toMatchObject({
      translationKey: "errors.dataTableTooManyTables",
      translationParams: { count: 51, max: 50 },
    });
  });

  test("a row is read against the columns another writer just committed", async () => {
    const own = await newTenant();
    const table = await createDataTable(
      own,
      { name: "Corrida", columns: [{ name: "a", type: "text" }] },
      appDb,
    );
    const id = idOf(table);
    let adding: Promise<unknown> | undefined;
    await runScopedOn(suDb, own, async (db) => {
      const [c] = table.columns;
      await db.dataTable.update({
        where: { id },
        data: { columns: [{ ...c, name: "b" }] as never },
      });
      const [me] = await db.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid()::int AS pid`;
      adding = createDataTableRows(own, id, [{ a: "1" }], appDb);
      adding.catch(() => {});
      expect(
        await waitUntilBlocked(suDb, me?.pid ?? -1, 1),
      ).toBeGreaterThanOrEqual(0);
    });
    expect((await refusal(adding as Promise<unknown>)).translationKey).toBe(
      "errors.dataTableUnknownColumn",
    );
  });

  test("another workspace neither reads nor writes the table", async () => {
    const table = await createDataTable(
      ctx,
      { ...PRICES, name: "Só minha" },
      appDb,
    );
    const id = idOf(table);
    const [row] = await createDataTableRows(ctx, id, [{ Produto: "x" }], appDb);
    const rowId = BigInt(row?.id ?? 0);
    const other = await newTenant();
    const tries = [
      () => getDataTable(other, id, appDb),
      () => updateDataTable(other, id, { name: "tomada" }, appDb),
      () => deleteDataTable(other, id, appDb),
      () => listDataTableRows(other, id, {}, appDb),
      () => createDataTableRows(other, id, [{ Produto: "y" }], appDb),
      () =>
        updateDataTableRow(other, id, rowId, { version: 1, values: {} }, appDb),
      () => deleteDataTableRows(other, id, [rowId], appDb),
    ];
    for (const attempt of tries) {
      expect((await refusal(attempt())).statusCode).toBe(404);
    }
    expect(await listDataTables(other, appDb)).toEqual([]);
    // The key of a row to its table carries the tenant, whatever the code asks for.
    const crossed = suDb.dataTableRow.create({
      data: { tenantId: other.tenantId as bigint, dataTableId: id },
    });
    expect(await crossed.then(() => "stored", isForeignKeyViolation)).toBe(
      true,
    );
  });

  test("the trail says who moved what and never holds a cell", async () => {
    const own = await newTenant();
    const table = await createDataTable(own, PRICES, appDb);
    const id = idOf(table);
    const [row] = await createDataTableRows(
      own,
      id,
      [{ Produto: "segredo-1" }],
      appDb,
    );
    const rowId = BigInt(row?.id ?? 0);
    const edit = { version: 1, values: { Produto: "segredo-2" } };
    await updateDataTableRow(own, id, rowId, edit, appDb);
    await deleteDataTableRows(own, id, [rowId], appDb);
    await updateDataTable(own, id, { description: "outra" }, appDb);
    // A save that moves nothing leaves no line.
    await updateDataTable(own, id, { description: "outra" }, appDb);
    await deleteDataTable(own, id, appDb);
    const trail = await suDb.auditLog.findMany({
      where: { tenantId: own.tenantId as bigint },
      orderBy: { id: "asc" },
      select: { action: true, target: true, before: true, after: true },
    });
    expect(trail.map((l) => l.action)).toEqual([
      "data_table.create",
      "data_table.rows_create",
      "data_table.rows_update",
      "data_table.rows_delete",
      "data_table.update",
      "data_table.delete",
    ]);
    expect(trail[2]?.after).toMatchObject({ columns: ["Produto"] });
    expect(JSON.stringify(trail)).not.toContain("segredo");
  });
});

describe.skipIf(!dbUp)("searching a table", () => {
  test("finds a number and a date as either language shows them, in their own columns only", async () => {
    const ctx = await newTenant();
    const id = idOf(await createDataTable(ctx, PRICES, appDb));
    await createDataTableRows(
      ctx,
      id,
      [
        { Produto: "a", Preço: 18.9, Validade: "2027-01-31" },
        { Produto: "b", Preço: 1234.5 },
        { Produto: "lote 18.9 de 2027-01-31" },
      ],
      appDb,
    );
    const found = async (search: string) =>
      (await listDataTableRows(ctx, id, { search }, appDb)).rows.map(
        (r) => r.values.Produto,
      );
    expect(await found("18,9")).toEqual(["a"]);
    expect(await found("31/01/2027")).toEqual(["a"]);
    expect(await found("1/31/27")).toEqual(["a"]);
    expect(await found("1.234,5")).toEqual(["b"]);
    expect(await found("18.9")).toEqual(["a", "lote 18.9 de 2027-01-31"]);
    expect(await found("99,9")).toEqual([]);
  });

  test("finds a yes or no cell by any spelling it is shown or stored as", async () => {
    const ctx = await newTenant();
    const id = idOf(await createDataTable(ctx, PRICES, appDb));
    await createDataTableRows(
      ctx,
      id,
      [
        { Produto: "a", Ativo: true },
        { Produto: "b", Ativo: false },
        { Produto: "simples" },
      ],
      appDb,
    );
    const found = async (search: string) =>
      (await listDataTableRows(ctx, id, { search }, appDb)).rows.map(
        (r) => r.values.Produto,
      );
    for (const yes of ["true", "Yes"]) expect(await found(yes)).toEqual(["a"]);
    for (const no of ["false", "Não", "nao", "No"])
      expect(await found(no)).toEqual(["b"]);
    expect(await found("sim")).toEqual(["a", "simples"]);
    // A part of the word is a part of a text, not an answer.
    expect(await found("si")).toEqual(["simples"]);
  });

  test("a date column that becomes text sorts by its values", async () => {
    const ctx = await newTenant();
    const table = await createDataTable(ctx, PRICES, appDb);
    const id = idOf(table);
    await createDataTableRows(
      ctx,
      id,
      [
        { Produto: "later", Validade: "2027-02-01" },
        { Produto: "sooner", Validade: "2027-01-01" },
      ],
      appDb,
    );
    await updateDataTable(
      ctx,
      id,
      {
        schemaVersion: table.schemaVersion,
        columns: table.columns.map((c) =>
          c.name === "Validade" ? { ...c, type: "text" as const } : c,
        ),
      },
      appDb,
    );
    const page = await listDataTableRows(
      ctx,
      id,
      { orderBy: "Validade" },
      appDb,
    );
    expect(page.rows.map((r) => r.values.Produto)).toEqual(["sooner", "later"]);
  });
});

describe.skipIf(!dbUp)("a CSV into a table", () => {
  const preview = (ctx: TenantContext, id: bigint, input: CsvImport) =>
    previewDataTableCsv(ctx, id, input, previewBase(appDb));
  const read = async (ctx: TenantContext, id: bigint) =>
    (await listDataTableRows(ctx, id, {}, appDb)).rows.map((r) => r.values);

  test("a preview writes nothing and the import does what it said", async () => {
    const ctx = await newTenant();
    const table = await createDataTable(ctx, PRICES, appDb);
    const id = idOf(table);
    await createDataTableRows(
      ctx,
      id,
      [{ Produto: "Café", Preço: 5, Ativo: true }, { Produto: "Chá" }],
      appDb,
    );
    const input: CsvImport = {
      csv: "Produto;Preço\r\nCAFÉ;9,90\r\nSuco;1.250,00\r\n",
      mode: "update",
      keyColumn: "produto",
    };
    const before = await getDataTable(ctx, id, appDb);
    const seen = await preview(ctx, id, input);
    expect(seen).toMatchObject({
      revision: before.revision,
      delimiter: ";",
      decimal: ",",
      created: 1,
      updated: 1,
      removed: 0,
      problemCount: 0,
    });
    expect(await getDataTable(ctx, id, appDb)).toEqual(before);

    const done = await importDataTableCsv(
      ctx,
      id,
      { ...input, revision: seen.revision },
      appDb,
    );
    expect(done).toMatchObject({ created: 1, updated: 1 });
    expect(await read(ctx, id)).toMatchObject([
      { Produto: "CAFÉ", Preço: 9.9, Ativo: true },
      { Produto: "Chá" },
      { Produto: "Suco", Preço: 1250 },
    ]);
    // The same file again moves nothing: no new revision and no line in the trail.
    const again = await importDataTableCsv(ctx, id, input, appDb);
    expect(again).toMatchObject({ unchanged: 2, revision: done.revision });
    const trail = await suDb.auditLog.findMany({
      where: {
        tenantId: ctx.tenantId as bigint,
        action: "data_table.rows_import",
      },
      select: { after: true },
    });
    expect(trail).toEqual([
      {
        after: {
          table: "Preços",
          mode: "update",
          created: 1,
          updated: 1,
          removed: 0,
        },
      },
    ]);
  });

  test("a replacement needs the revision of a preview nothing moved since", async () => {
    const ctx = await newTenant();
    const table = await createDataTable(ctx, PRICES, appDb);
    const id = idOf(table);
    await createDataTableRows(ctx, id, [{ Produto: "a" }], appDb);
    const input: CsvImport = { csv: "Produto\nb\nc", mode: "replace" };
    const blind = await refusal(importDataTableCsv(ctx, id, input, appDb));
    expect(blind).toMatchObject({ statusCode: 422, field: "revision" });

    const seen = await preview(ctx, id, input);
    expect(seen).toMatchObject({ created: 2, removed: 1 });
    const checked = { ...input, revision: seen.revision };
    await createDataTableRows(ctx, id, [{ Produto: "meanwhile" }], appDb);
    const moved = await refusal(importDataTableCsv(ctx, id, checked, appDb));
    expect(moved).toMatchObject({ statusCode: 409, field: "revision" });
    expect(await read(ctx, id)).toHaveLength(2);

    const now = await preview(ctx, id, input);
    await importDataTableCsv(
      ctx,
      id,
      { ...input, revision: now.revision },
      appDb,
    );
    expect((await read(ctx, id)).map((v) => v.Produto)).toEqual(["b", "c"]);
  });

  test("one bad line keeps the whole file out, and the preview says which", async () => {
    const ctx = await newTenant();
    const id = idOf(await createDataTable(ctx, PRICES, appDb));
    const input: CsvImport = {
      csv: "Produto,Preço\na,1\nb,caro\n",
      mode: "append",
    };
    const seen = await preview(ctx, id, input);
    expect(seen.problems).toMatchObject([{ line: 3, column: "Preço" }]);
    const refused = await refusal(importDataTableCsv(ctx, id, input, appDb));
    expect(refused).toMatchObject({ statusCode: 422, field: "csv" });
    expect(await read(ctx, id)).toEqual([]);
  });

  test("a full table goes out and comes back within the limits of a file", async () => {
    const ctx = await newTenant();
    const id = idOf(await createDataTable(ctx, PRICES, appDb));
    const lines = Array.from(
      { length: DATA_TABLE_LIMITS.rows },
      (_, i) =>
        `"produto ""${i}"" ${"x".repeat(700)}",${i}.5,true,2026-12-31,Esgotado`,
    );
    const csv = `Produto,Preço,Ativo,Validade,Situação\n${lines.join("\n")}`;
    await importDataTableCsv(ctx, id, { csv, mode: "append" }, appDb);
    const out = await exportDataTableCsv(ctx, id, {}, appDb);
    expect(out).toMatchObject({ fileName: "precos.csv", rows: 5000 });
    const back = await preview(ctx, id, {
      csv: out.csv,
      mode: "update",
      keyColumn: "Produto",
    });
    expect(back).toMatchObject({ unchanged: 5000, created: 0, updated: 0 });

    const more = await refusal(
      importDataTableCsv(ctx, id, { csv: "Produto\na", mode: "append" }, appDb),
    );
    expect(more.translationKey).toBe("errors.dataTableTooManyRows");
  });

  test("a refused import names the lines, in the caller's language", async () => {
    const own = await newTenant();
    const id = idOf(await createDataTable(own, PRICES, appDb));
    const bad = Array.from({ length: 25 }, (_, i) => `Bolo ${i};abc`);
    const input = {
      csv: ["Produto;Preço", "Pão;5", ...bad].join("\n"),
      mode: "append" as const,
    };
    const e = await refusal(importDataTableCsv(own, id, input, appDb));
    const body = refusalBody(e, "pt-BR");
    expect(body.field).toBe("csv");
    expect(body.problemCount).toBe(25);
    expect(body.problems).toHaveLength(20);
    expect(body.problems?.[0]).toEqual({
      line: 3,
      column: "Preço",
      reason: expect.stringContaining('"abc" não é um número'),
    });
    // No value of the file in the sentence, which goes to the server's log.
    expect(e.message).not.toContain("abc");

    const preview = await previewDataTableCsv(
      own,
      id,
      input,
      previewBase(appDb),
    );
    expect(preview.problemCount).toBe(25);
    expect(body.problems).toEqual(
      problemsIn("pt-BR", preview.problems).slice(0, 20),
    );
  });

  test("another workspace neither imports into a table nor exports it", async () => {
    const id = idOf(await createDataTable(await newTenant(), PRICES, appDb));
    const other = await newTenant();
    for (const attempt of [
      () => exportDataTableCsv(other, id, {}, appDb),
      () =>
        importDataTableCsv(other, id, { csv: "a\n1", mode: "append" }, appDb),
    ]) {
      expect((await refusal(attempt())).statusCode).toBe(404);
    }
  });
});

describe.skipIf(!dbUp)("data tables over MCP", () => {
  const principal = (
    ctx: TenantContext,
    scopes = ["mcp:read", "mcp:write"],
  ): VerifiedToken =>
    ({
      userId: 1n,
      tenantId: ctx.tenantId,
      role: "TENANT_ADMIN",
      scopes,
      clientId: "c",
      jti: "j",
    }) as VerifiedToken;

  const data = (r: { ok: boolean; data?: unknown; error?: string }) => {
    if (!r.ok) throw new Error(r.error);
    return r.data as Record<string, never>;
  };

  test("a preview shows what the apply leaves and leaves nothing itself", async () => {
    const ctx = await newTenant();
    const who = principal(ctx);
    const deps = { base: appDb };
    const args = { name: "Preços", columns: PRICES.columns };
    const preview = data(await dataTableCreate(who, args, deps)) as unknown as {
      preview: { table: DataTableDto };
    };
    expect(preview.preview.table.slug).toBe("precos");
    expect(data(await dataTableList(who, deps)).tables).toEqual([] as never);

    const made = data(
      await dataTableCreate(who, { ...args, dry_run: false }, deps),
    ) as unknown as { table: DataTableDto };
    const table_id = made.table.id;
    const add = { table_id, rows: [{ Produto: "Pão", Preço: 1 }] };
    await dataTableRowsAdd(who, add, deps);
    data(await dataTableRowsAdd(who, { ...add, dry_run: false }, deps));
    const page = data(
      await dataTableRowsList(who, { table_id, search: "pao" }, deps),
    ) as unknown as {
      matched: number;
      rows: { id: string; version: number }[];
    };
    expect(page.matched).toBe(1);
    const row = page.rows[0] as { id: string; version: number };

    const edit = {
      table_id,
      row_id: row.id,
      version: row.version,
      values: { Preço: 2 },
      dry_run: false,
    };
    expect(data(await dataTableRowUpdate(who, edit, deps)).row).toMatchObject({
      values: { Preço: 2 },
    });
    const named = await dataTableRowUpdate(
      who,
      { ...edit, version: row.version + 1, keys: "id" },
      deps,
    );
    expect(named).toMatchObject({
      ok: false,
      error: expect.stringContaining('the id "Preço"'),
    });
    const stale = await dataTableRowUpdate(who, edit, deps);
    expect(stale).toMatchObject({ ok: false });

    const drop = {
      table_id,
      schema_version: 1,
      columns: [{ name: "Preço", type: "number" }],
      dry_run: false,
    };
    const { revision } = (
      data(await dataTableList(who, deps)).tables as unknown as DataTableDto[]
    )[0] as DataTableDto;
    const loss = await dataTableUpdate(who, drop, deps);
    expect(loss).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        `confirm_data_loss: true and revision: ${revision}`,
      ),
    });
    const lost = await dataTableUpdate(
      who,
      { ...drop, confirm_data_loss: true, revision },
      deps,
    );
    expect(lost.ok).toBe(true);

    const gone = { table_id, row_ids: [row.id], dry_run: false };
    expect(data(await dataTableRowsDelete(who, gone, deps))).toMatchObject({
      deleted: 1,
    });
    data(await dataTableDelete(who, { table_id, dry_run: false }, deps));
    expect(data(await dataTableList(who, deps)).tables).toEqual([] as never);
  });

  test.each(["1.234", "10,5"])(
    "text that is not plainly a number, %p, keeps the column and the cells, over REST and MCP",
    async (text) => {
      const ctx = await newTenant();
      const who = principal(ctx);
      const deps = { base: appDb };
      const table = await createDataTable(
        ctx,
        { name: "Fretes", columns: [{ name: "Valor", type: "text" }] },
        appDb,
      );
      const id = idOf(table);
      await createDataTableRows(
        ctx,
        id,
        [{ Valor: text }, { Valor: "890" }],
        appDb,
      );
      const now = async () => ({
        table: await getDataTable(ctx, id, appDb),
        rows: (await listDataTableRows(ctx, id, {}, appDb)).rows,
      });
      const before = await now();
      const columns = table.columns.map((c) => ({
        ...c,
        type: "number" as const,
      }));

      const rest = await refusal(
        updateDataTable(
          ctx,
          id,
          {
            schemaVersion: table.schemaVersion,
            columns,
            confirmDataLoss: true,
            revision: before.table.revision,
          },
          appDb,
        ),
      );
      expect(rest.statusCode).toBe(422);
      const body = refusalBody(rest, "pt-BR");
      expect(body.field).toBe("columns");
      expect(body.error).toContain(`"${text}"`);
      if (text === "1.234") {
        expect(body.error).toContain("Escreva 1234 ou 1.2340");
      }
      expect(await now()).toEqual(before);

      const args = {
        table_id: table.id,
        schema_version: table.schemaVersion,
        columns,
        confirm_data_loss: true,
        revision: before.table.revision,
      };
      for (const dry_run of [true, false]) {
        const mcp = await dataTableUpdate(who, { ...args, dry_run }, deps);
        expect(mcp).toMatchObject({
          ok: false,
          error: expect.stringContaining(`"${text}"`),
        });
      }
      expect(await now()).toEqual(before);
    },
  );

  test("a file is previewed, refused by line and imported", async () => {
    const ctx = await newTenant();
    const who = principal(ctx);
    const deps = { base: appDb };
    const table_id = (await createDataTable(ctx, PRICES, appDb)).id;
    const args = {
      table_id,
      csv: "Produto,Preço\na,1",
      mode: "append" as const,
    };
    expect(data(await dataTableImport(who, args, deps)).preview).toMatchObject({
      created: 1,
    });
    const bad = { ...args, csv: "Produto,Preço\na,x", dry_run: false };
    const refused = await dataTableImport(who, bad, deps);
    expect(refused).toMatchObject({
      ok: false,
      error: expect.stringContaining('line 2, "Preço": "x" is not a number'),
    });
    data(await dataTableImport(who, { ...args, dry_run: false }, deps));
    expect(
      data(await dataTableExport(who, { table_id, delimiter: ";" }, deps)),
    ).toMatchObject({
      rows: 1,
      csv: expect.stringContaining("\r\na;1;;;\r\n"),
    });
  });

  test("a fleet token's tenant selector is not taken for a field", async () => {
    const ctx = await newTenant();
    const who = principal(ctx);
    const deps = { base: appDb };
    const created = data(
      await dataTableCreate(
        who,
        { ...PRICES, tenant: "x", dry_run: false } as never,
        deps,
      ),
    );
    const table_id = String((created as { table?: { id?: string } }).table?.id);
    expect(
      await dataTableExport(who, { table_id, tenant: "x" } as never, deps),
    ).toMatchObject({ ok: true });
  });

  test("a token that only reads writes nothing", async () => {
    const r = await dataTableCreate(
      principal(await newTenant(), ["mcp:read"]),
      { name: "x", columns: [], dry_run: false },
      { base: appDb },
    );
    expect(r).toMatchObject({ ok: false });
  });
});
