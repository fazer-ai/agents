import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import basePrisma from "@/api/lib/prisma";
import { problemsIn } from "@/api/lib/refusal";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import { MAX_NUMBER } from "@/modules/data-tables/columns";
import {
  CSV_PROBLEMS_TOLD,
  type CsvExportOptions,
  type CsvImport,
  exportDataTableCsv,
  importDataTableCsv,
  previewDataTableCsv,
} from "@/modules/data-tables/csv-transfer";
import {
  DATA_TABLE_LIMITS,
  DATA_TABLE_VERSION_RANGE,
} from "@/modules/data-tables/limits";
import { LOOKUP_OPS } from "@/modules/data-tables/lookup";
import { testLookup } from "@/modules/data-tables/lookup-run";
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
  dataTableReferences,
  deleteDataTable,
  getDataTable,
  listDataTables,
  updateDataTable,
} from "@/modules/data-tables/service";
import { previewBase } from "@/modules/mcp/preview-base";

// Data tables: rows an operator defines for an agent to look up exactly (docs/data-tables.md).
// TENANT_ADMIN. The refusals of the module, registered for the i18n extractor:
// translate('errors.dataTableAmbiguousNumber', 'the file does not settle which decimal mark it uses, as in "{{value}}"; say which one it is')
// translate('errors.dataTableAmbiguousDate', '"{{value}}" can be read two ways; say whether the day or the month comes first')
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
// translate('errors.dataTableCsvColumnTwice', 'another column of the file already fills "{{column}}"')
// translate('errors.dataTableCsvEmpty', 'it needs a line with the column names and at least one row under it')
// translate('errors.dataTableCsvExtraFields', 'the line has {{count}} values and the header has {{columns}} columns')
// translate('errors.dataTableCsvHeaderRepeated', 'the file has this column twice')
// translate('errors.dataTableCsvHeaderUnknown', 'it matches no column of the table; choose one or leave it out')
// translate('errors.dataTableCsvKeyColumn', 'To update rows, name the column that identifies each one. A yes or no column cannot.')
// translate('errors.dataTableCsvKeyEmpty', 'the key is empty')
// translate('errors.dataTableCsvKeyMissing', 'the file has no column for the key')
// translate('errors.dataTableCsvKeyNotUnique', 'more than one row of the table has the key "{{value}}"')
// translate('errors.dataTableCsvKeyRepeated', 'the key "{{value}}" is already on line {{line}}')
// translate('errors.dataTableCsvMoved', 'The table changed since the preview. Preview the file again.')
// translate('errors.dataTableCsvProblems', 'The file has problems ({{count}}) and nothing was imported. Preview it to see each one.')
// translate('errors.dataTableCsvNothingKept', 'all it has is in columns left out of the import')
// translate('errors.dataTableCsvRequired', 'it is required and is empty')
// translate('errors.dataTableCsvRevisionMissing', 'To replace the rows, send the revision the preview answered with.')
// translate('errors.dataTableCsvRowTooBig', 'the row would take {{bytes}} bytes and the limit is {{max}}')
// translate('errors.dataTableCsvTooBig', 'it has {{bytes}} bytes and the limit is {{max}}')
// translate('errors.dataTableCsvTooManyRows', 'it has {{rows}} rows and a table holds {{max}}')
// translate('errors.dataTableCsvUnclosed', 'the quote opened on line {{line}} never closes')
// translate('errors.dataTableCsvUnreadable', 'The file cannot be read: {{reason}}.')
// translate('errors.dataTableDataLoss', 'This erases filled cells of these columns: {{columns}}. Nothing was saved. Confirm the loss to go ahead.')
// translate('errors.dataTableExpectsBoolean', 'it takes true or false')
// translate('errors.dataTableExpectsNumber', 'it takes a number')
// translate('errors.dataTableExpectsText', 'it takes text')
// translate('errors.dataTableNothingVisible', 'Every column is hidden from agents, so there is nothing to look up.')
// translate('errors.dataTableInUse', 'These agents look this table up: {{agents}}. Nothing was deleted. Confirm to delete it anyway.')
// translate('errors.dataTableInvalidCell', 'Column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidCellAt', 'Row {{row}}, column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidColumn', 'Column "{{column}}": {{reason}}.')
// translate('errors.dataTableInvalidColumns', 'Columns: {{reason}}.')
// translate('errors.dataTableInvalidText', 'This text cannot be used: {{reason}}.')
// translate('errors.dataTableLookupFilters', 'A lookup takes up to {{max}} conditions; this has {{count}}.')
// translate('errors.dataTableLookupNoValue', 'the condition needs a value; to find empty cells use is_empty')
// translate('errors.dataTableLookupOp', 'Column "{{column}}" does not take "{{op}}". It takes: {{allowed}}.')
// translate('errors.dataTableLossRevisionMissing', 'To confirm the loss, send the revision it was shown at.')
// translate('errors.dataTableNameTaken', 'You already have a table called "{{name}}".')
// translate('errors.dataTableNoColumns', 'a table needs at least one column')
// translate('errors.dataTableNotBoolean', '"{{value}}" is neither yes nor no; write true or false')
// translate('errors.dataTableNotDate', '"{{value}}" is not a date; write it as year-month-day, like 2026-12-31')
// translate('errors.dataTableNotFound', 'Table not found.')
// translate('errors.dataTableNotNumber', '"{{value}}" is not a number; write it like {{example}}, with no currency or thousands separator')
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
// translate('errors.dataTableSlugShape', 'The identifier must start with a letter, hold only lowercase letters, digits and single underscores between them, and have at most {{max}} characters.')
// translate('errors.dataTableSlugTaken', 'The identifier "{{slug}}" is already used by another table or tool.')
// translate('errors.dataTableTenantRows', 'The workspace would have {{rows}} rows across its tables and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTextTooLong', 'it has {{length}} characters and the limit is {{max}}')
// translate('errors.dataTableTooBig', 'The table would take {{bytes}} bytes and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTooManyColumns', 'there are {{count}} columns and the limit is {{max}}')
// translate('errors.dataTableTooManyOptions', 'it has {{count}} options and the limit is {{max}}')
// translate('errors.dataTableTooManyRows', 'The table would have {{rows}} rows and the limit is {{max}}. Nothing was saved.')
// translate('errors.dataTableTooManyTables', 'The workspace would have {{count}} tables and the limit is {{max}}.')
// translate('errors.dataTableTypeAmbiguous', 'Column "{{column}}" cannot become a number: some values can be read two ways (rows: {{count}}), such as {{examples}}. Correct the cells first. Write {{whole}} or {{decimal}} instead of "{{value}}".')
// translate('errors.dataTableTypeUnfit', 'Column "{{column}}" cannot change type: some values do not fit the new type (rows: {{count}}), such as {{examples}}. Correct them first.')
// translate('errors.dataTableUnknownColumn', 'The table has no column "{{column}}". Its columns: {{columns}}.')
// translate('errors.dataTableUnknownColumnId', 'The table has no column with the id "{{id}}"; it may have been removed. Its columns: {{columns}}. Nothing was saved.')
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
    t.Nullable(
      t.String({
        description:
          "An id, as GET returns it, is that column: its cells stay, whatever its name is now. `null` is a new column, even under the name of a stored one, whose cells are then lost. Left out, it is the column of that name, or a new one when there is none.",
      }),
    ),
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
          "Accepts erasing the filled cells of a removed column or option. Without it, that change is refused with the count. Takes `revision`.",
      }),
    ),
    revision: t.Optional(
      t.Integer({
        ...VERSION,
        description:
          "Required with `confirmDataLoss`: the `revision` that refusal answered with. When the table changed since, the loss is counted and refused again.",
      }),
    ),
  }),
]);

// The values are `t.Unknown` for the reason code-tools.controller.ts gives: a record schema rebuilds
// the map, and the service is what says which column a key names.
const VALUES =
  "Cells by column, which `keys` names. A column left out is empty on a new row and unchanged on an edit; null clears a cell. Numbers and booleans go as JSON values, dates as YYYY-MM-DD.";

const rowKeys = t.Optional(
  t.Union([t.Literal("name"), t.Literal("id")], {
    description:
      "What the keys of the cells are. `name`, the default, ignores case and accents. `id` is the column's fixed id, which a rename does not change; then a number or boolean column takes no text, and an id the table does not have refuses the whole write.",
  }),
);

export const rowsBody = t.Object({
  rows: t.Array(t.Unknown({ description: VALUES })),
  keys: rowKeys,
});

export const rowUpdateBody = t.Object({
  version: t.Integer({
    ...VERSION,
    description:
      "The `version` the row was read with. A 409 means the row changed since.",
  }),
  values: t.Unknown({ description: VALUES }),
  keys: rowKeys,
});

const tableId = t.String({ description: "Table id (BigInt as a string)." });
const rowId = t.String({ description: "Row id (BigInt as a string)." });

const delimiterField = t.Union(
  [t.Literal(","), t.Literal(";"), t.Literal("\t")],
  {
    description: "What separates the columns.",
  },
);
const decimalField = t.Union([t.Literal("."), t.Literal(",")], {
  description: "The decimal mark of the numbers.",
});

export const importBody = t.Object({
  csv: t.String({
    description: `The file's text: a line with the column names, then one line per row. Up to ${L.csvBytes} bytes and ${L.rows} rows.`,
  }),
  mode: t.Union(
    [t.Literal("append"), t.Literal("replace"), t.Literal("update")],
    {
      description:
        "`append` adds every line as a new row. `replace` swaps all the rows for the file's. `update` changes the row whose `keyColumn` matches and adds the ones that match none, and leaves alone the cells of columns the file does not have.",
    },
  ),
  keyColumn: t.Optional(
    t.String({
      description:
        "Required by `update`: the column that says which row a line is about. A key repeated in the file or in the table is refused.",
    }),
  ),
  delimiter: t.Optional(delimiterField),
  decimal: t.Optional(decimalField),
  dates: t.Optional(
    t.Union([t.Literal("dmy"), t.Literal("mdy")], {
      description:
        "Whether the day or the month comes first in dates like 05/04/2026. Without it and `decimal`, both are read from what the file itself proves, and a value left open is refused.",
    }),
  ),
  mapping: t.Optional(
    t.Array(
      t.Object({
        header: t.String(),
        column: t.Nullable(t.String()),
      }),
      {
        description:
          "Which column a header of the file fills, when its name is not the column's. A null column leaves it out.",
      },
    ),
  ),
  revision: t.Optional(
    t.Integer({
      ...VERSION,
      description:
        "The `revision` the preview answered with. Required by `replace`. A 409 means the table changed since.",
    }),
  ),
});

export const queryBody = t.Object({
  filters: t.Optional(
    t.Array(
      t.Object({
        column: t.String({ description: "A column's name." }),
        op: t.UnionEnum([...LOOKUP_OPS], {
          description:
            "Text and option columns take `eq` and `contains`; number and date columns `eq`, `gt`, `gte`, `lt` and `lte`; boolean columns `eq`; any column `is_empty`.",
        }),
        value: t.Optional(
          t.Nullable(
            t.Union(
              [
                t.String(),
                t.Number({ minimum: -MAX_NUMBER, maximum: MAX_NUMBER }),
              ],
              {
                description:
                  "What to compare with, except for `is_empty`. Text ignores case and accents, a number is a JSON number or a text with a point as the decimal mark, dates are YYYY-MM-DD.",
              },
            ),
          ),
        ),
      }),
      {
        description: `Up to ${L.lookupFilters} conditions, all of which a row has to meet.`,
      },
    ),
  ),
  orderBy: t.Optional(t.String({ description: "A column's name to sort by." })),
  descending: t.Optional(
    t.Boolean({ description: "Sorts from last to first." }),
  ),
  limit: t.Optional(
    t.Integer({
      minimum: 1,
      maximum: L.lookupRowsMax,
      description: `Rows to answer. Default ${L.lookupRows}.`,
    }),
  ),
  offset: t.Optional(
    t.Integer({
      minimum: 0,
      maximum: L.rows,
      description: "Matching rows to skip. Default 0.",
    }),
  ),
});

// What the 422 of an import adds to the error body (RefusalBody in lib/refusal.ts).
const importProblems = {
  problems: t.Optional(
    t.Array(
      t.Object({
        line: t.Number({ description: "The line of the file, from 1." }),
        column: t.Nullable(
          t.String({ description: "Null when it is the whole line." }),
        ),
        reason: t.String({ description: "In the caller's language." }),
      }),
      {
        maxItems: CSV_PROBLEMS_TOLD,
        description: "The first problems of the file, in its order.",
      },
    ),
  ),
  problemCount: t.Optional(
    t.Number({ description: "How many problems the file has in all." }),
  ),
};

// What the 409 of a loss adds to it.
const lossRevision = {
  revision: t.Optional(
    t.Number({
      description:
        "With `field` `confirmDataLoss`: the table's revision the loss was counted at. Send it back with `confirmDataLoss`.",
    }),
  ),
};

// What the 409 of a table in use adds to it.
const inUseAgents = {
  agents: t.Optional(
    t.Array(t.Object({ id: t.String(), name: t.String() }), {
      description:
        "With `field` `confirmInUse`: every agent granted the table now. Send their ids back in `confirmInUse`.",
    }),
  ),
};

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
      response: errors(
        400,
        401,
        403,
        404,
        [
          409,
          "the columns changed since they were read, or the change erases filled cells (`field` is `confirmDataLoss`).",
          lossRevision,
        ],
        422,
      ),
      params: t.Object({ id: tableId }),
      body: updateBody,
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params, query }) => {
      await deleteDataTable(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        undefined,
        {
          confirmInUse: query.confirmInUse
            ?.split(",")
            .map((agent) => requireDbId(agent.trim(), "confirmInUse")),
        },
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete data table",
        "Delete a table, all its rows and every agent's grant of it. While agents are granted it, this answers 409 with them (`agents`) unless `confirmInUse` has the id of each one.",
      ),
      response: errors(400, 401, 403, 404, [
        409,
        "agents not in `confirmInUse` are granted the table (`field` is `confirmInUse`).",
        inUseAgents,
      ]),
      params: t.Object({ id: tableId }),
      query: t.Object({
        confirmInUse: t.Optional(
          t.String({
            description:
              "The ids of the agents known to lose the table, separated by commas. One granted it that is not here refuses the delete, and an id that no longer has it is ignored.",
          }),
        ),
      }),
    },
  )
  .get(
    "/:id/references",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      references: await dataTableReferences(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Data table references",
        "The agents granted this table (`agents`) and the ones whose prompt or settings name one of its tools (`mentions`).",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: tableId }),
    },
  )
  .post(
    "/:id/query",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      ...(await testLookup(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Test a lookup",
        "Run the lookup an agent granted this table would run, and answer what it would read (`text`). Columns hidden from agents do not exist here. Works on a table that is off or granted to nobody.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId }),
      body: queryBody,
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
        undefined,
        { keys: body.keys },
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
      body: rowsBody,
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
          keys: body.keys,
        },
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Update row", "Change cells of one row."),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId, rowId }),
      body: rowUpdateBody,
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
  )
  .post(
    "/:id/import/preview",
    async ({ tenantContext, params, body, request }) => {
      const { problems, ...report } = await previewDataTableCsv(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as CsvImport,
        previewBase(basePrisma),
      );
      return {
        instance: instanceIdentity,
        ...report,
        problems: problemsIn(request.headers.get("accept-language"), problems),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Preview a CSV import",
        "Read the file against the table and write nothing: how each header and value was read, how many rows would be created, updated and removed, and up to 50 `problems` with their line, column and reason (`problemCount` is all of them).",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: tableId }),
      body: importBody,
    },
  )
  .post(
    "/:id/import",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      ...(await importDataTableCsv(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as CsvImport,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Import a CSV",
        "Import the file, all of it or none: a single problem refuses it, and the 422 carries the first ones as `problems`, in the shape the preview answers with.",
      ),
      response: errors(400, 401, 403, 404, 409, [
        422,
        "a file with problems in its lines, which `problems` names. The field is absent from the other refusals, such as a file that cannot be read.",
        importProblems,
      ]),
      params: t.Object({ id: tableId }),
      body: importBody,
    },
  )
  .get(
    "/:id/export",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      ...(await exportDataTableCsv(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        query as CsvExportOptions,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Export as CSV",
        "Every row as CSV text, which the import reads back to the same values. A text a spreadsheet would run as a formula goes out behind an apostrophe, which the import takes off.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: tableId }),
      query: t.Object({
        delimiter: t.Optional(delimiterField),
        decimal: t.Optional(decimalField),
      }),
    },
  );
