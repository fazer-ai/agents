import type {
  StructuredToolInterface,
  ToolRunnableConfig,
} from "@langchain/core/tools";
import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import type { DataTableColumn } from "@/modules/data-tables/columns";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import {
  LOOKUP_OPS,
  type LookupFilter,
  lookupDescription,
  lookupText,
} from "@/modules/data-tables/lookup";
import { agentLookup } from "@/modules/data-tables/lookup-run";
import { dataTableQueryToolName } from "@/modules/data-tables/slug";
import { acted, didNothing } from "./call-scope";
import { markEffectFree } from "./effect-free";
import { failableTool, toolFailure } from "./failure";
import { markSensitiveTool } from "./sensitive";

// One read tool per table the agent was granted: `query_<slug>`. A condition the table does not take
// comes back as an ordinary result saying what it takes, so the model corrects the call. Design:
// docs/data-tables.md, "The agent's lookup".

export interface DataTableSelection {
  tableId: bigint;
  name: string;
  slug: string;
  description: string | null;
  // Only the ones the agent may see, and never empty.
  columns: DataTableColumn[];
  sensitive: boolean;
}

export interface DataTableToolDeps {
  tenantId: bigint;
  agentId: bigint;
  base?: PrismaClient;
}

const L = DATA_TABLE_LIMITS;

// The same schema for every table: the columns are in the description and are checked at the call,
// against the table as it is then.
export const dataTableToolSchema = z.object({
  filters: z
    .array(
      z.object({
        column: z.string().describe("A column's name."),
        op: z
          .enum(LOOKUP_OPS)
          .describe(
            "Text and option columns: eq, contains. Number and date columns: eq, gt, gte, lt, lte. Boolean columns: eq. Any column: is_empty.",
          ),
        value: z.coerce
          .string()
          .optional()
          .describe(
            "What to compare with; leave out for is_empty. Text ignores case and accents. Numbers use a point as the decimal mark and no thousands separator (1234.56). Dates are YYYY-MM-DD. Booleans are true or false.",
          ),
      }),
    )
    .optional()
    .describe(
      `Up to ${L.lookupFilters} conditions, and a row has to meet all of them. Without any, every row matches.`,
    ),
  order_by: z.string().optional().describe("A column's name to sort by."),
  descending: z.boolean().optional().describe("Sorts from last to first."),
  limit: z
    .number()
    .optional()
    .describe(
      `How many rows to return: ${L.lookupRows} by default, up to ${L.lookupRowsMax}.`,
    ),
  offset: z
    .number()
    .optional()
    .describe("How many matching rows to skip, to read the next page."),
});

// The schema turns a null value into the word "null", so it is read from the call as the model wrote
// it. Without a value, the condition is refused in a sentence that names is_empty.
function withoutNulls(
  filters: LookupFilter[] | undefined,
  written: Record<string, unknown> | undefined,
): LookupFilter[] | undefined {
  const raw = Array.isArray(written?.filters) ? written.filters : [];
  return filters?.map((f, i) =>
    raw[i]?.value === null ? { ...f, value: undefined } : f,
  );
}

const UNAVAILABLE =
  "This table is not available right now, so nothing was looked up. Answer without it, and do not guess what it holds.";

export function buildDataTableTool(
  table: DataTableSelection,
  deps: DataTableToolDeps,
): StructuredToolInterface {
  const name = dataTableQueryToolName(table.slug);
  const ctx: TenantContext = {
    tenantId: deps.tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  };
  const tool = failableTool(
    async (
      input: z.infer<typeof dataTableToolSchema>,
      config: ToolRunnableConfig,
    ) => {
      try {
        const found = await agentLookup(
          ctx,
          {
            agentId: deps.agentId,
            tableId: table.tableId,
            expectSensitive: table.sensitive,
          },
          {
            filters: withoutNulls(input.filters, config.toolCall?.args),
            orderBy: input.order_by,
            descending: input.descending,
            limit: input.limit,
            offset: input.offset,
          },
          deps.base,
        );
        return found.ok
          ? acted(lookupText(found.answer))
          : didNothing(UNAVAILABLE);
      } catch (e) {
        if (e instanceof AppError) {
          return didNothing(`Nothing was looked up. ${e.message}`);
        }
        // NOTE: the driver's message carries SQL and a host: it stays in the server log.
        logger.warn({ err: e, tool: name }, "data table lookup failed");
        return toolFailure(
          `${name} failed: the table could not be read. Answer without it, and do not guess what it holds.`,
        );
      }
    },
    {
      name,
      description: lookupDescription(table),
      schema: dataTableToolSchema,
    },
  );
  return markEffectFree(table.sensitive ? markSensitiveTool(tool) : tool);
}

export function buildDataTableTools(
  tables: readonly DataTableSelection[],
  deps: DataTableToolDeps,
): StructuredToolInterface[] {
  return tables.map((t) => buildDataTableTool(t, deps));
}
