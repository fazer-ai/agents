import { Prisma } from "@/../generated/prisma/client";

// What one table's pass of the retention sweep is made of (src/modules/flowlog/retention.ts runs it).

// When a pass runs and for whom. `logCutoff` is `now` less `FLOWLOG_RETENTION_DAYS`.
export interface SweepClock {
  tenantId: bigint;
  now: Date;
  logDays: number;
  logCutoff: Date;
}

// One batch of a table: how many rows it examined, which decides whether the table is done, and how
// many of them it deleted. For a plain delete the two are the same number.
export type Step = (
  db: Prisma.TransactionClient,
  rows: number,
) => Promise<{ examined: number; deleted: number; advance?: () => void }>;

export interface SweepPass {
  step: Step;
  // Asked when a batch comes back short, for a table whose outer predicate can keep a picked row: a
  // short batch then does not prove the table is empty. It sits beside the delete so the two cannot
  // fall out of step.
  rowsLeft?: Prisma.Sql;
}

export type SweepPassOf = (clock: SweepClock) => SweepPass;

export function deleteStep(batch: (rows: number) => Prisma.Sql): Step {
  return async (db, rows) => {
    const n = await db.$executeRaw(batch(rows));
    return { examined: n, deleted: n };
  };
}

// The plain delete of the rows `where` names. `id = ANY(ARRAY(...))`, never `id IN (...)`: the array is
// computed once, and the delete walks the primary key. Planned as a semi join, the IN form rescans the
// tenant's rows once per row picked: 29 s for a batch of 100 over 700k expired rows, measured under RLS.
export function deleteExpired(table: string, where: Prisma.Sql): SweepPass {
  const name = Prisma.raw(table);
  return {
    step: deleteStep(
      (rows) => Prisma.sql`
      DELETE FROM ${name} WHERE id = ANY(ARRAY(
        SELECT id FROM ${name} WHERE ${where} LIMIT ${rows}))`,
    ),
  };
}

// The same for rows a concurrent write can bring back inside the window: the predicate is repeated
// outside, so such a row is re-checked under its row lock and kept.
export function deleteExpiredRechecked(
  table: string,
  where: Prisma.Sql,
): SweepPass {
  const name = Prisma.raw(table);
  return {
    step: deleteStep(
      (rows) => Prisma.sql`
      DELETE FROM ${name} WHERE id = ANY(ARRAY(
        SELECT id FROM ${name} WHERE ${where} LIMIT ${rows}))
        AND ${where}`,
    ),
    rowsLeft: Prisma.sql`SELECT EXISTS(SELECT 1 FROM ${name} WHERE ${where}) AS more`,
  };
}
