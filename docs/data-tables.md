# Data tables

Rows an operator keeps (prices, delivery fees, stock) for an agent to look up exactly. A knowledge base answers by similarity, which is the wrong tool for "how much is the 500 ml açaí": a table returns the row or says there is none.

Two models: `DataTable` (name, slug, columns, switches) and `DataTableRow` (the cells of one row, as JSON keyed by column id). Both are tenant-scoped with the usual RLS pair, and a row's key to its table is composite, `(tenant_id, data_table_id)`, so no code path can hang a row on another tenant's table. Both editions carry all of it.

| File | What it owns |
| --- | --- |
| `columns.ts` | the column type and `parseCell`, pure and imported by the console |
| `structure.ts` | validating a list of columns, and moving the rows to a new one, pure |
| `slug.ts` | the slug and the three tool names it holds |
| `limits.ts` | every limit, in one object |
| `store.ts` | the locks, the size checks and the batch writes |
| `service.ts` | the table: list, get, create, update, delete |
| `rows.ts` | the rows: list, add, edit, delete |
| `csv.ts` | reading and writing CSV text, pure and imported by the console |
| `csv-plan.ts` | what a file would do to a table, pure |
| `csv-transfer.ts` | the import, its preview and the export |

REST is `/v1/data-tables`, MCP the `data_table_*` tools, the console Components → Tables. All three call the same functions and are TENANT_ADMIN to write.

## A cell has one form

Every door goes through `parseCell`, so the same text means the same value wherever it came from.

- **Text**: trimmed, `\r\n` becomes `\n`, empty is an empty cell. Up to 1,000 characters.
- **Number**: up to 15 significant digits, which a double holds exactly. Longer codes belong in a text column, and the refusal says so. As text it takes a point or a comma as the decimal mark. `1.234` and `1,234` are refused as ambiguous: a thousand in one country, a bit more than one in another. A JSON number is never ambiguous.
- **Yes or no**: a boolean, or one of a few words in Portuguese and English.
- **Date**: `YYYY-MM-DD`, and a day that exists.
- **Option**: matched without case or accents, stored as the option is spelled.

An empty cell is an absent key, never an empty string or a null. Beside `data`, each row stores `search`: the text and option cells without case or accents, which is what searching and sorting compare.

## Columns

A column has a fixed `id`, and a row's cells are keyed by it, so renaming or reordering columns touches no row. An update takes the whole list: a column matched by `id` (or by name, when no id is sent) keeps its cells, and one left out is removed.

- Changing the type converts every cell, and refuses with a count and examples when one does not convert.
- Making a column required refuses while some row has it empty.
- Removing a filled column, or an option in use, refuses with the count until `confirmDataLoss` is sent.

An update of the columns also sends the `schemaVersion` it read, and gets a 409 when it moved. A row edit sends the row's `version` for the same reason. `revision` moves with every change to rows or columns, and tells a reader of several pages that the table changed in between.

`agentVisible: false` on a column means no agent learns it exists. `sensitive` on a table keeps what an agent looks up out of the logs and of Langfuse. `enabled: false` hides the table from every agent and keeps its rows and grants.

## Limits hold under concurrency

50 tables and 50,000 rows per workspace; per table, 30 columns, 5,000 rows and 4 MB; per row, 4 KB. A write takes up to 200 rows, all or none, and so does a delete.

Counting and inserting under READ COMMITTED would let two writers each see the last free place. So a write that adds rows or a table takes the workspace's lock, and every write takes the table's row lock, before reading what it checks. The order is fixed, and a new path has to follow it: tool names (`lockToolNames`), then the workspace (`lockTenantData`), then the table (`lockTable`). A writer that waits past the lock timeout answers 409, "another change is still running", never a 500.

## Tool names

A slug is derived from the name at creation and never changes, because the agent's tool is named after it. It holds three names: `query_<slug>`, `insert_<slug>` and `update_<slug>`. HTTP tools, code tools and tools brought in by an agent import are refused those names, and a table never takes a slug whose names something already answers to: derived from the name it gets a number, sent explicitly it is refused.

The names are held by the tables that exist, not by the prefix. An HTTP tool called `query_orders` is fine while no table has the slug `orders`. No built-in tool may start with `query_` or `insert_`, and `tests/modules/data-table-columns.test.ts` refuses a new one that starts with `update_`.

## CSV

The file travels as text in JSON, up to 5 MB, through REST, MCP and the console alike. The console decodes it (UTF-8, UTF-16 by its mark, otherwise Windows-1252, which is what Excel saves) and the server never sees bytes.

An import has three modes. `append` adds every line. `replace` swaps all the rows, and requires the `revision` the preview answered with. `update` finds the row by `keyColumn`, adds the lines that match none, and leaves alone the cells of columns the file does not have. A cell the file has and leaves empty is emptied, and one missing because the line ends early is left alone. A line whose only content is in columns left out of the import is refused, since its row would be blank. A text key matches without case or accents, and one repeated in the file or in the table is refused.

It is whole or nothing: one line with a problem refuses the file. The preview is the import run to the end and rolled back, so the two cannot disagree. It answers how every header and value was read, the counts, and up to 50 problems by line, column and reason. A header that matches no column is a problem until `mapping` gives it a column or leaves it out, so no data is dropped in silence.

**What the file leaves open is refused, not guessed.** The delimiter is the one that splits every line like the header, and an export quotes any text holding one of the three. The decimal mark and the order of day and month are taken from values only one reading allows (`1.234,56`, `31/12/2026`), across all the number or date columns. With no such value, `1.234` and `5/4/2026` are problems, and `decimal` or `dates` settles them.

**An export reads back to the same values.** A number that would be ambiguous is written with one more zero (`1.1250`), and a row with every cell empty is written as `""` so it is not taken for a blank line. A text a spreadsheet would run as a formula (one that starts with `=`, `+`, `-`, `@`, a tab or a carriage return) goes out behind an apostrophe, and so does one that already has apostrophes there. The import takes exactly one off the same texts, and `'90s` is touched by neither. The preview counts the cells that lose one.

## The audit trail

Creating, editing and deleting a table, and adding, editing and deleting rows, each write a line with who did it, the table and how many rows or which columns moved. An import writes one line, with its mode and its counts. No cell value is ever in it, and neither is a description, only the fact that it changed.
