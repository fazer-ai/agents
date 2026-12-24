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
| `lookup.ts` | a lookup's conditions, and the text a model reads, pure |
| `lookup-run.ts` | running a lookup, for an agent and for the operator's test |
| `bundle.ts` | the tables an exported agent carries, and storing them on import |

REST is `/v1/data-tables`, MCP the `data_table_*` tools, the console Components → Tables. All three call the same functions and are TENANT_ADMIN to write.

## A cell has one form

Every door goes through `parseCell`, so the same text means the same value wherever it came from.

- **Text**: trimmed, `\r\n` becomes `\n`, empty is an empty cell. Up to 1,000 characters.
- **Number**: up to 15 significant digits, which a double holds exactly. Longer codes belong in a text column, and the refusal says so. As text it takes a point as the decimal mark and no thousands separator, so `1.234` is a bit more than one and any comma is refused. The console uses the browser's own number field, which follows the reader's language, and sends a JSON number. Only a CSV file may write numbers another way (see below).
- **Yes or no**: a boolean, or one of a few words in Portuguese and English.
- **Date**: `YYYY-MM-DD`, and a day that exists.
- **Option**: matched without case or accents, stored as the option is spelled.

An empty cell is an absent key, never an empty string or a null. Beside `data`, each row stores `search`: the text and option cells without case or accents, which is what searching and sorting compare. A search also finds a number or a date as either language shows it, and a yes or no cell by the whole word (`yes`, `sim`, `true`).

## Columns

A column has a fixed `id`, and a row's cells are keyed by it, so renaming or reordering columns touches no row. An update takes the whole list: a column sent with its `id` keeps its cells, one with `id: null` is new even under the name of a stored column, and one with no `id` is matched by name, or is new when no column has the name. A stored column the list does not match is removed.

- Changing the type converts every cell, and refuses with a count and examples when one does not convert. A stored text such as `1.234` refuses the change to number too, although typed it is a decimal: whoever wrote it may have meant a thousand, and the change would replace the only copy. The refusal says to write `1234` or `1.2340`. A code (`007`, `+55`) refuses it too: as a number it would be another value.
- Making a column required refuses while some row has it empty.
- Removing a filled column, or an option in use, refuses with the count and the `revision` it was counted at. `confirmDataLoss` goes with that `revision`: when the table moved since, the loss is counted and refused again, so nobody erases a cell the warning did not count.

An update of the columns also sends the `schemaVersion` it read, and gets a 409 when it moved. A row edit sends the row's `version` for the same reason. `keys` says what names the cells of a row: `name` (the default) or `id`. The console always writes by `id`, so a form opened before a rename writes to the column it showed. By `id`, one id the table does not have refuses the whole write, and a number or boolean column takes no text, so what was typed for a column that changed type is refused instead of converted. `revision` moves with every change to rows or columns, and tells a reader of several pages that the table changed in between.

`agentVisible: false` on a column means no agent learns it exists. `sensitive` on a table keeps what an agent looks up out of the logs and of Langfuse. `enabled: false` hides the table from every agent and keeps its rows and grants.

## Limits hold under concurrency

50 tables and 50,000 rows per workspace; per table, 30 columns, 5,000 rows and 4 MB; per row, 4 KB. A write takes up to 200 rows, all or none, and so does a delete.

Counting and inserting under READ COMMITTED would let two writers each see the last free place. So a write that adds rows or a table takes the workspace's lock, and every write takes the table's row lock, before reading what it checks. The order is fixed, and a new path has to follow it: tool names (`lockToolNames`), then the workspace (`lockTenantData`), then the table (`lockTable`). A writer that waits past the lock timeout, or whose statement the database cancels for its time, answers 409, "another change is still running", never a 500.

## Tool names

A slug is derived from the name at creation and never changes, because the agent's tool is named after it. It holds three names: `query_<slug>`, `insert_<slug>` and `update_<slug>`. HTTP tools, code tools and tools brought in by an agent import are refused those names, and a table never takes a slug whose names something already answers to: derived from the name it gets a number, sent explicitly it is refused.

The names are held by the tables that exist, not by the prefix. An HTTP tool called `query_orders` is fine while no table has the slug `orders`. No built-in tool may start with `query_` or `insert_`, and `tests/modules/data-table-columns.test.ts` refuses a new one that starts with `update_`.

## The agent's lookup

An agent is granted a table on its Tools tab (`source = DATA_TABLE` in `agent_tool_selections`, one row per table) and gets one read tool, `query_<slug>` (`src/graph/tools/data-tables.ts`). Fail-closed: a table that is off, or whose every column is hidden, builds no tool. Both editions and voice agents have it. An agent on questions and rules does not: a rule runs with fixed arguments, and a lookup exists to be asked with what the customer said. Its grants stay stored and count again when a model decides (`selectionsFor` in `src/graph/tools/name-owners.ts`).

**The schema is the same for every table, and the columns are in the description.** Conditions name a column as text and are checked at the call against the table as it is then, so a column renamed during a turn is answered with the current names instead of failing the schema. A condition the table does not take comes back as an ordinary result saying what it takes. The description always lists every visible column. Their descriptions and options go in while the whole fits 3,000 characters, and the ones left out are counted.

**The grant, the table and its columns are read at the call.** Turning the table off, revoking the grant or hiding a column counts from the next lookup, even inside a turn that began before. A table marked sensitive after the tool was built is not read by it, because that turn's logs do not know to leave the values out.

What a lookup takes:

- Up to 10 conditions, all of which a row has to meet. Text and option columns take `eq` and `contains`, numbers and dates `eq`, `gt`, `gte`, `lt` and `lte`, yes or no columns `eq`, and any column `is_empty`. Text ignores case and accents.
- A number as in a cell: a JSON number, or text with a point as the decimal mark.
- `order_by`, `descending`, `limit` (10 by default, up to 50) and `offset`.

It answers `matched` (every row that meets the conditions), whole rows up to 12,000 characters, `next_offset` when there are more, and the `revision`, which tells the model to start over when it moves between pages. With nothing found, the result itself says not to invent a value.

A hidden column reads exactly like one that does not exist, in the refusals too. Hiding a column does not reach back: what an agent already read in a conversation stays in that conversation's history, and it can repeat it.

`POST /v1/data-tables/:id/query`, `data_table_query` and "Test a lookup" on the table's page run the same code on any table, granted or off. REST and the console also answer `text`, which is what the model would read.

Deleting a table takes its grants with it, so it is refused with those agents until `confirmInUse` has the id of each one. An agent granted the table after the list was shown refuses the delete again, with the list as it is now, and one that lost it since is ignored. `GET /:id/references` lists them, and also the agents whose prompt or settings name one of its tools, which nothing rewrites.

## Travelling with an agent

An agent export names a granted table by its slug. With the components it carries the table's columns and switches, and with `tableRows=true` (a switch in the export dialog, REST only) every row, hidden columns included, up to 10,000 rows and 8 MB across the tables. The rows are the operator's content, so the secret scan does not read them.

An import never changes a table that is already there:

- **The same slug, with every column of the file and the same types:** the table is granted as it is, with the rows it has. A warning says so, and names the columns that differ. Another warns when the table is off here and on in the file, since the agent does not get its tool.
- **The same slug, with a column missing or of another type:** nothing is granted, and the warning names the columns.
- **No such slug:** the table is created. When its name is taken it gets a number. Rows go in all or none: when one does not read or they do not fit, the table is created empty and the warning says why, in the language of who imports.
- **One of its three tool names belongs to another tool:** neither the table nor the grant is stored.

None of these fails the import of the agent. Creating a table writes the same audit line as the console does, with the rows that came. An import that runs out of time, by its own size or by waiting for another write to the workspace's tables, answers 409, and nothing of it is stored.

## CSV

The file travels as text in JSON, up to 5 MB, through REST, MCP and the console alike. The console decodes it (UTF-8, UTF-16 by its mark, otherwise Windows-1252, which is what Excel saves) and the server never sees bytes.

An import has three modes. `append` adds every line. `replace` swaps all the rows, and requires the `revision` the preview answered with. `update` finds the row by `keyColumn`, adds the lines that match none, and leaves alone the cells of columns the file does not have. A cell the file has and leaves empty is emptied, and one missing because the line ends early is left alone. A line whose only content is in columns left out of the import is refused, since its row would be blank. A text key matches without case or accents. One repeated in the file is refused at its line, and one repeated in the table refuses the file, whether or not the file names it.

It is whole or nothing: one line with a problem refuses the file. The preview is the import run to the end and rolled back, so the two cannot disagree. It answers how every header and value was read, the counts, and up to 50 problems by line, column and reason. A refused import answers 422 with the first 20 in the same shape (`problems` and `problemCount`), and the MCP tool names the same 20. A header that matches no column is a problem until `mapping` gives it a column or leaves it out, so no data is dropped in silence.

**What the file leaves open is refused, not guessed.** The delimiter is the one that splits every line like the header, among those that leave no quote out of place, since quoted text may hold any of the three. An export quotes any text that does. The decimal mark and the order of day and month are taken from values only one reading allows (`1.234,56`, `31/12/2026`), across all the number or date columns. Every number is then read with that one mark, and one written with the other is a problem of its line. With no such value, or with values proving both marks, the file gets a single problem asking for `decimal`. `5/4/2026` is a problem of each line until `dates` settles it.

**An export reads back to the same values.** A number that could also be read as a thousand is written with one more zero (`1.1250`), and a row with every cell empty is written as `""` so it is not taken for a blank line. A text a spreadsheet would run as a formula (one that starts with `=`, `+`, `-`, `@`, a tab or a carriage return) goes out behind an apostrophe, and so does one that already has apostrophes there. The import takes exactly one off the same texts, and `'90s` is touched by neither. The preview counts the cells that lose one.

## The audit trail

Creating, editing and deleting a table, and adding, editing and deleting rows, each write a line with who did it, the table and how many rows or which columns moved. An import writes one line, with its mode and its counts. No cell value is ever in it, and neither is a description, only the fact that it changed.
