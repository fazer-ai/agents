import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import {
  runScopedOn,
  SCOPED_SNAPSHOT_TX_OPTIONS,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { cellText, readColumns, readRowData } from "./columns";
import {
  agentColumns,
  type LookupAnswer,
  type LookupArgs,
  type LookupCondition,
  lookupAnswer,
  lookupText,
  planLookup,
} from "./lookup";
import { orderSql } from "./rows";
import { tableNotFound } from "./store";

const COMPARE = {
  eq: Prisma.sql`=`,
  gt: Prisma.sql`>`,
  gte: Prisma.sql`>=`,
  lt: Prisma.sql`<`,
  lte: Prisma.sql`<=`,
} as const;

// Numbers compare as JSON values, whose order is defined for any pair, so no cast can fail on a cell.
function conditionSql({ column, op, value }: LookupCondition): Prisma.Sql {
  const id = column.id;
  if (op === "is_empty" || value === null) {
    return Prisma.sql`("data"->>${id}) IS NULL`;
  }
  const text = cellText(value);
  if (op === "contains") {
    return Prisma.sql`strpos("search"->>${id}, ${text}) > 0`;
  }
  switch (column.type) {
    case "number":
      return Prisma.sql`(jsonb_typeof("data"->${id}) = 'number' AND "data"->${id} ${COMPARE[op]} to_jsonb(${text}::numeric))`;
    case "text":
    case "option":
      return Prisma.sql`("search"->>${id}) = ${text}`;
    default:
      return Prisma.sql`("data"->>${id}) COLLATE "C" ${COMPARE[op]} ${text}`;
  }
}

const TABLE = {
  id: true,
  columns: true,
  enabled: true,
  sensitive: true,
  revision: true,
} as const;

interface LookupTable {
  id: bigint;
  columns: unknown;
  revision: number;
}

async function runLookup(
  db: ScopedDb,
  table: LookupTable,
  args: LookupArgs,
): Promise<LookupAnswer> {
  const columns = agentColumns(readColumns(table.columns));
  const plan = planLookup(columns, args);
  const where = [
    Prisma.sql`"data_table_id" = ${table.id}`,
    ...plan.conditions.map(conditionSql),
  ];
  const matching = Prisma.join(where, " AND ");
  const [count] = await db.$queryRaw<{ matched: number }[]>`
    SELECT count(*)::int AS matched FROM "data_table_rows" WHERE ${matching}`;
  const rows = await db.$queryRaw<{ data: unknown }[]>`
    SELECT "data" FROM "data_table_rows" WHERE ${matching}
     ORDER BY ${orderSql(plan.order, plan.descending)}
     LIMIT ${plan.limit} OFFSET ${plan.offset}`;
  return lookupAnswer(
    columns,
    {
      matched: count?.matched ?? 0,
      rows: rows.map((r) => readRowData(r.data)),
      revision: table.revision,
    },
    plan.offset,
  );
}

export type AgentLookup =
  | { ok: true; answer: LookupAnswer }
  // The table is off, not granted any more, or became sensitive after the turn's tools were built.
  | { ok: false };

// A lookup by an agent. The grant, the table and its columns are read HERE, not when the turn began:
// whatever the operator changed in between already counts. `expectSensitive` is what the tool was
// built as: a table marked sensitive since would be read into logs that do not know it, so nothing
// is read.
export async function agentLookup(
  ctx: TenantContext,
  who: { agentId: bigint; tableId: bigint; expectSensitive: boolean },
  args: LookupArgs,
  base: PrismaClient = basePrisma,
): Promise<AgentLookup> {
  return runScopedOn(
    base,
    ctx,
    async (db) => {
      const grant = await db.agentToolSelection.findFirst({
        where: {
          agentId: who.agentId,
          source: "DATA_TABLE",
          dataTableId: who.tableId,
        },
        select: { dataTable: { select: TABLE } },
      });
      const table = grant?.dataTable;
      if (
        !table?.enabled ||
        (table.sensitive && !who.expectSensitive) ||
        agentColumns(readColumns(table.columns)).length === 0
      ) {
        return { ok: false };
      }
      return { ok: true, answer: await runLookup(db, table, args) };
    },
    SCOPED_SNAPSHOT_TX_OPTIONS,
  );
}

export interface LookupTest extends LookupAnswer {
  // Exactly what the model would read.
  text: string;
}

// The operator's test of a lookup: the same run, on a table that may be off or granted to nobody.
export async function testLookup(
  ctx: TenantContext,
  tableId: bigint,
  args: LookupArgs,
  base: PrismaClient = basePrisma,
): Promise<LookupTest> {
  return runScopedOn(
    base,
    ctx,
    async (db) => {
      const table = await db.dataTable.findUnique({
        where: { id: tableId },
        select: TABLE,
      });
      if (!table) throw tableNotFound();
      if (agentColumns(readColumns(table.columns)).length === 0) {
        throw new AppError(
          "Every column is hidden from agents, so there is nothing to look up.",
          409,
          "errors.dataTableNothingVisible",
        );
      }
      const answer = await runLookup(db, table, args);
      return { ...answer, text: lookupText(answer) };
    },
    SCOPED_SNAPSHOT_TX_OPTIONS,
  );
}
