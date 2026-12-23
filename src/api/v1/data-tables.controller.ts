import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  DATA_TABLE_LIMITS,
  DATA_TABLE_VERSION_RANGE,
} from "@/modules/data-tables/limits";
import {
  createDataTableRows,
  deleteDataTableRows,
  listDataTableRows,
  updateDataTableRow,
} from "@/modules/data-tables/rows";
import {
  createDataTable,
  type DataTableCreate,
  type DataTableUpdate,
  deleteDataTable,
  getDataTable,
  listDataTables,
  updateDataTable,
} from "@/modules/data-tables/service";

// Data tables: rows an operator defines for an agent to look up exactly (docs/data-tables.md).
// TENANT_ADMIN. The refusals of the module, registered for the i18n extractor:
// translate('errors.dataTableAmbiguousNumber', '"{{value}}" can be read two ways; write {{whole}} or {{decimal}}')
// translate('errors.dataTableBadLimit', 'The page size must be a whole number from 1 to {{max}}.')
// translate('errors.dataTableBadOffset', 'The start of the page must be a whole number of 0 or more.')
// translate('errors.dataTableBatchSize', 'Send from 1 to {{max}} rows at a time; this has {{count}}.')
// translate('errors.dataTableBusy', 'Another change to this table is still running. Try again in a moment.')
// translate('errors.dataTableCellRequired', 'Column "{{column}}" is required.')
// translate('errors.dataTableCellRequiredAt', 'Row {{row}}: column "{{column}}" is required.')
// translate('errors.dataTableCellTooLong', 'the text has {{length}} characters and the limit is {{max}}')
// translate('errors.dataTableColumnNameOneLine', 'the name has to fit on one line')
// translate('errors.dataTableColumnNameReserved', 'the name is reserved')
// translate('errors.dataTableColumnRepeated', 'another column has this name (case and accents do not count)')
// translate('errors.dataTableColumnUnknown', 'its id names no column of this table; leave the id out to create a column')
// translate('errors.dataTableColumnUnnamed', 'every column needs a name')
// translate('errors.dataTableDataLoss', 'This erases filled cells of these columns: {{columns}}. Nothing was saved. Confirm the loss to go ahead.')
// translate('errors.dataTableExpectsBoolean', 'it takes true or false')
// translate('errors.dataTableExpectsNumber', 'it takes a number')
// translate('errors.dataTableExpectsText', 'it takes text')
// translate('errors.dataTableInvalidCell', 'Column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidCellAt', 'Row {{row}}, column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidColumn', 'Column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidColumns', 'Columns: {{reason}}.')
// translate('errors.dataTableInvalidText', 'This text cannot be used: {{reason}}.')
// translate('errors.dataTableNameTaken', 'You already have a table called "{{name}}".')
// translate('errors.dataTableNoColumns', 'a table needs at least one column')
// translate('errors.dataTableNotBoolean', '"{{value}}" is neither yes nor no; write true or false')
// translate('errors.dataTableNotDate', '"{{value}}" is not a date; write it as year-month-day, like 2026-12-31')
// translate('errors.dataTableNotFound', 'Table not found.')
// translate('errors.dataTableNotNumber', '"{{value}}" is not a number; write it like 1234.56, with no currency or thousands separator')
// translate('errors.dataTableNotOption', '"{{value}}" is not one of the options: {{options}}')
// translate('errors.dataTableNumberTooLong', 'a number has at most 15 digits; use a text column for codes and long identifiers')
// translate('errors.dataTableOptionRepeated', 'the option "{{option}}" appears twice (case and accents do not count)')
// translate('errors.dataTableOptionsMissing', 'a column of options needs at least one option')
// translate('errors.dataTableRequiredEmpty', 'Column "{{column}}" cannot be required while it has empty cells (rows: {{count}}). Fill them in first.')
// translate('errors.dataTableRowMoved', 'This row changed since you opened it. Reload and apply your change again.')
// translate('errors.dataTableRowNotFound', 'Row not found in this table.')
// translate('errors.dataTableRowTooBig', 'One row would take {{bytes}} bytes and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableSchemaMoved', 'The columns of this table changed since you opened it. Reload and apply your change again.')
// translate('errors.dataTableSchemaVersionMissing', 'Send the schema version the table was read with to change its columns.')
// translate('errors.dataTableSlugShape', 'The identifier must start with a letter, hold only lowercase letters, digits and underscores, and have at most {{max}} characters.')
// translate('errors.dataTableSlugTaken', 'The identifier "{{slug}}" is already used by another table or tool.')
// translate('errors.dataTableTenantRows', 'The workspace would have {{rows}} rows across its tables and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTextTooLong', 'it has {{length}} characters and the limit is {{max}}')
// translate('errors.dataTableTooBig', 'The table would take {{bytes}} bytes and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTooManyColumns', 'there are {{count}} columns and the limit is {{max}}')
// translate('errors.dataTableTooManyOptions', 'it has {{count}} options and the limit is {{max}}')
// translate('errors.dataTableTooManyRows', 'The table would have {{rows}} rows and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTooManyTables', 'The workspace would have {{count}} tables and the limit is {{max}}.')
// translate('errors.dataTableTypeUnfit', 'Column "{{column}}" cannot change type: some values do not fit the new type (rows: {{count}}), such as {{examples}}. Correct them first.')
// translate('errors.dataTableUnknownColumn', 'The table has no column "{{column}}". Its columns: {{columns}}.')
// translate('errors.dataTableUnnamed', 'the table needs a name')

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// A query string's number, handed on as it is when it is not one, for the service to refuse.
function queryNumber(raw: string | undefined): number | undefined {
  return raw === undefined || raw.trim() === "" ? undefined : Number(raw);
}

const L = DATA_TABLE_LIMITS;
const VERSION = {
  minimum: DATA_TABLE_VERSION_RANGE.min,
  maximum: DATA_TABLE_VERSION_RANGE.max,
};

const columnBody = t.Object({
  id: t.Optional(
    t.String({
      description:
        "An existing column's fixed id, as GET returns it. Send it to rename the column and keep its cells. Without it, a column is matched by name, and an unknown name creates one.",
    }),
  ),
  name: t.String({
    description: `Up to ${L.columnNameChars} characters, unique in the table (case and accents do not count).`,
  }),
  type: t.Union(
    [
      t.Literal("text"),
      t.Literal("number"),
      t.Literal("boolean"),
      t.Literal("date"),
      t.Literal("option"),
    ],
    {
      description:
        "What the cells hold. `date` is YYYY-MM-DD; `option` is one of `options`. Changing it converts the cells, and refuses when one does not convert.",
    },
  ),
  required: t.Optional(
    t.Boolean({
      description: "Whether every row must fill it. Default false.",
    }),
  ),
  description: t.Optional(
    t.Nullable(
      t.String({
        description: `What the column holds, read by the agent. Up to ${L.columnDescriptionChars} characters.`,
      }),
    ),
  ),
  options: t.Optional(
    t.Array(t.String(), {
      description: `The values an \`option\` column takes: up to ${L.options}, of up to ${L.optionChars} characters each.`,
    }),
  ),
  agentVisible: t.Optional(
    t.Boolean({
      description:
        "Off, no agent ever learns the column exists: not its name, not its cells. Default true.",
    }),
  ),
});

// Exported for the schema-drift guard in tests: a field the service accepts and this omits is
// stripped by Elysia before it arrives.
export const createBody = t.Object({
  name: t.String({
    description: `Up to ${L.nameChars} characters, unique in the workspace.`,
  }),
  slug: t.Optional(
    t.String({
      description:
        "What the agent's tool is named after (`query_<slug>`). Derived from the name when omitted, with a number when taken. It never changes afterwards.",
    }),
  ),
  description: t.Optional(
    t.Nullable(
      t.String({
        description: `What the table holds and when to look it up, read by the agent. Up to ${L.descriptionChars} characters.`,
      }),
    ),
  ),
  columns: t.Array(columnBody, {
    description: `From 1 to ${L.columns} columns, in the order they are shown.`,
  }),
  enabled: t.Optional(
    t.Boolean({
      description: "Whether agents can look it up. Default true.",
    }),
  ),
  sensitive: t.Optional(
    t.Boolean({
      description:
        "Whether what an agent looks up in this table is kept out of the logs and of Langfuse. Default false.",
    }),
  ),
});

export const updateBody = t.Composite([
  t.Partial(t.Omit(createBody, ["slug"])),
  t.Object({
    schemaVersion: t.Optional(
      t.Integer({
        ...VERSION,
        description:
          "Required with `columns`: the `schemaVersion` the table was read with. A 409 means the columns changed since.",
      }),
    ),
    confirmDataLoss: t.Optional(
      t.Boolean({
        description:
          "Accepts erasing the filled cells of a removed column or option. Without it, that change is refused with the count.",
      }),
    ),
  }),
]);

// The values are `t.Unknown` for the reason code-tools.controller.ts gives: a record schema rebuilds
// the map, and the service is what says which column a key names.
const VALUES =
  "Cells by column name. A column left out is empty on a new row and unchanged on an edit; null clears a cell. Numbers and booleans go as JSON values, dates as YYYY-MM-DD.";

const tableId = t.String({ description: "Table id (BigInt as a string)." });
const rowId = t.String({ description: "Row id (BigInt as a string)." });

export const dataTablesController = new Elysia({
  prefix: "/v1/data-tables",
  tags: ["Resources"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      tables: await listDataTables(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List data tables",
        "List the workspace's data tables with their columns and row counts.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      table: await getDataTable(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Get data table", "Fetch one data table by id."),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: tableId }),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      table: await createDataTable(
        ctxOrThrow(tenantContext),
        body as DataTableCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create data table",
        `Create an empty table. A workspace holds up to ${L.tablesPerTenant} tables and ${L.rowsPerTenant} rows across them.`,
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      body: createBody,
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      table: await updateDataTable(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as DataTableUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update data table",
        "Update fields of a table. `columns` is the whole list: a column left out is removed with its cells.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId }),
      body: updateBody,
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params }) => {
      await deleteDataTable(ctxOrThrow(tenantContext), requireDbId(params.id));
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Delete data table", "Delete a table and all its rows."),
      response: errors(400, 401, 403, 404, 409),
      params: t.Object({ id: tableId }),
    },
  )
  .get(
    "/:id/rows",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      ...(await listDataTableRows(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        {
          limit: queryNumber(query.limit),
          offset: queryNumber(query.offset),
          search: query.search,
          orderBy: query.orderBy,
          descending: query.descending === "true",
        },
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List rows",
        "One page of a table's rows, with how many there are (`total`) and how many match the search (`matched`).",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: tableId }),
      query: t.Object({
        limit: t.Optional(
          t.String({
            description: `Rows per page, 1 to ${L.rowsPerPage}. Default 50.`,
          }),
        ),
        offset: t.Optional(
          t.String({ description: "Rows to skip. Default 0." }),
        ),
        search: t.Optional(
          t.String({
            description:
              "Only rows with this text in some cell. Case and accents do not count.",
          }),
        ),
        orderBy: t.Optional(
          t.String({
            description:
              "The name of a column to sort by. Default: the order the rows were created in.",
          }),
        ),
        descending: t.Optional(
          t.String({ description: "`true` sorts from the highest down." }),
        ),
      }),
    },
  )
  .post(
    "/:id/rows",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      rows: await createDataTableRows(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body.rows,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Add rows",
        `Add from 1 to ${L.rowsPerWrite} rows, all of them or none. A table holds up to ${L.rows} rows and ${L.tableBytes} bytes, a row up to ${L.rowBytes} bytes, and a text cell up to ${L.cellChars} characters.`,
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId }),
      body: t.Object({ rows: t.Array(t.Unknown({ description: VALUES })) }),
    },
  )
  .patch(
    "/:id/rows/:rowId",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      row: await updateDataTableRow(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.rowId),
        {
          version: body.version,
          values: body.values as Record<string, unknown>,
        },
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Update row", "Change cells of one row."),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId, rowId }),
      body: t.Object({
        version: t.Integer({
          ...VERSION,
          description:
            "The `version` the row was read with. A 409 means the row changed since.",
        }),
        values: t.Unknown({ description: VALUES }),
      }),
    },
  )
  .delete(
    "/:id/rows/:rowId",
    async ({ tenantContext, params }) => {
      await deleteDataTableRows(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        [requireDbId(params.rowId)],
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Delete row", "Delete one row."),
      response: errors(400, 401, 403, 404, 409),
      params: t.Object({ id: tableId, rowId }),
    },
  )
  .post(
    "/:id/rows/delete",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      ...(await deleteDataTableRows(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body.ids.map((id) => requireDbId(id)),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete rows",
        `Delete from 1 to ${L.rowsPerWrite} rows by id, all of them or none.`,
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId }),
      body: t.Object({ ids: t.Array(rowId) }),
    },
  );
