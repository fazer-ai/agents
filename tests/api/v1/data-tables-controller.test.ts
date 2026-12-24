import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Value } from "@sinclair/typebox/value";
import type { TSchema } from "elysia";
import {
  createBody,
  queryBody,
  rowsBody,
  rowUpdateBody,
  updateBody,
} from "@/api/v1/data-tables.controller";
import { rowUpdateSchema } from "@/modules/data-tables/rows";
import {
  dataTableCreateSchema,
  dataTableUpdateSchema,
} from "@/modules/data-tables/service";
import { columnInputSchema } from "@/modules/data-tables/structure";
import { buildMcpServer } from "@/modules/mcp/server";

// The drift guard tools-controller.test.ts holds: Elysia strips a body field the route does not
// declare, so each field the service accepts has to be declared or it is dropped in silence.
describe("data-tables controller bodies vs service schemas (drift guard)", () => {
  const keys = (o: object) => Object.keys(o).sort();

  test("create, update and each column declare what the service accepts", () => {
    expect(keys(createBody.properties)).toEqual(
      keys(dataTableCreateSchema.shape),
    );
    expect(keys(updateBody.properties)).toEqual(
      keys(dataTableUpdateSchema.shape),
    );
    expect(keys(createBody.properties.columns.items.properties)).toEqual(
      keys(columnInputSchema.shape),
    );
    expect(keys(rowUpdateBody.properties)).toEqual(keys(rowUpdateSchema.shape));
    expect(keys(rowsBody.properties)).toEqual(["keys", "rows"]);
  });

  test("a column's id goes as text, null or not at all", () => {
    for (const id of [{ id: "c1" }, { id: null }, {}]) {
      const columns = [{ ...id, name: "A", type: "text" }];
      expect(Value.Check(updateBody as TSchema, { columns })).toBe(true);
    }
  });
});

// A model writes null for a value it does not have, and the agent's tool takes it with is_empty. A
// test of the lookup has to answer the same. What null does then is planLookup's.
// A number goes as JSON too, which the console sends and nobody has to spell.
describe.each([
  ["null", { column: "Preço", op: "is_empty", value: null }],
  ["number", { column: "Preço", op: "gte", value: -14.5 }],
])("a condition with a %s value", (_kind, condition) => {
  const filters = [condition];

  test("goes through REST", () => {
    expect(Value.Check(queryBody as TSchema, { filters })).toBe(true);
  });

  test("goes through MCP", async () => {
    const server = buildMcpServer({
      userId: 1n,
      tenantId: 1n,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read"],
      clientId: "c",
      jti: "j",
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "value-kinds", version: "0" });
    await client.connect(clientSide);
    // The id is refused by the handler, past the schema and before any database.
    const out = await client.callTool({
      name: "data_table_query",
      arguments: { table_id: "x", filters },
    });
    await client.close();
    expect(JSON.stringify(out.content)).not.toContain("filters");
  });
});
