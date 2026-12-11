import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import { renameCustomTool } from "@/modules/tool-definitions/rename";
import { until } from "./poll";

// Renames an HTTP tool while `read` is between its reads: `table` is locked first, `read` starts and
// waits on it, and the rename commits before the lock goes. A reader in one snapshot sees the rules
// and the tool's name from the same side of the rename. Reads in separate transactions can see the
// rules from before it and the name from after.
export async function renameMidRead<T>(
  app: PrismaClient,
  su: PrismaClient,
  tenantId: bigint,
  tool: { id: bigint; from: string; to: string },
  read: () => Promise<T>,
  table = "tool_definitions",
): Promise<T> {
  let reading: Promise<T> | undefined;
  await runScopedOn(
    app,
    { tenantId, userId: null, role: "TENANT_ADMIN" },
    async (db) => {
      await db.$executeRawUnsafe(
        `LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`,
      );
      reading = read();
      await until(`the reader to wait on ${table}`, async () => {
        const [w] = await su.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query ILIKE ${`%${table}%`}`;
        return (w?.n ?? 0n) > 0n;
      });
      await renameCustomTool(db, {
        kind: "http",
        id: tool.id,
        from: tool.from,
        to: tool.to,
        reason: "console",
      });
    },
  );
  if (!reading) throw new Error("no read");
  return reading;
}
