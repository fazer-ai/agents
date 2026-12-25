-- An agent's grant of a data table. Additive: every existing row has a null data_table_id and stays
-- valid. The key carries the tenant, so no grant can name a table of another workspace.
BEGIN;

ALTER TABLE "agent_tool_selections" ADD COLUMN "data_table_id" BIGINT;

ALTER TABLE "agent_tool_selections" ADD CONSTRAINT "agent_tool_selections_tenant_id_data_table_id_fkey" FOREIGN KEY ("tenant_id", "data_table_id") REFERENCES "data_tables"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly the target matching `source` is set: a new source gets its own arm, and an IS NULL in every
-- other one.
ALTER TABLE "agent_tool_selections" DROP CONSTRAINT "agent_tool_selection_source_target_check";
ALTER TABLE "agent_tool_selections" ADD CONSTRAINT "agent_tool_selection_source_target_check" CHECK (
  ("source" = 'HTTP'        AND "tool_definition_id" IS NOT NULL AND "mcp_server_connection_id" IS NULL AND "integration_instance_id" IS NULL AND "document_template_id" IS NULL AND "code_tool_definition_id" IS NULL AND "data_table_id" IS NULL)
  OR ("source" = 'MCP'         AND "mcp_server_connection_id" IS NOT NULL AND "tool_definition_id" IS NULL AND "integration_instance_id" IS NULL AND "document_template_id" IS NULL AND "code_tool_definition_id" IS NULL AND "data_table_id" IS NULL)
  OR ("source" = 'INTEGRATION' AND "integration_instance_id" IS NOT NULL AND "tool_definition_id" IS NULL AND "mcp_server_connection_id" IS NULL AND "document_template_id" IS NULL AND "code_tool_definition_id" IS NULL AND "data_table_id" IS NULL)
  OR ("source" = 'DOCUMENT'    AND "document_template_id" IS NOT NULL AND "tool_definition_id" IS NULL AND "mcp_server_connection_id" IS NULL AND "integration_instance_id" IS NULL AND "code_tool_definition_id" IS NULL AND "data_table_id" IS NULL)
  OR ("source" = 'CODE'        AND "code_tool_definition_id" IS NOT NULL AND "tool_definition_id" IS NULL AND "mcp_server_connection_id" IS NULL AND "integration_instance_id" IS NULL AND "document_template_id" IS NULL AND "data_table_id" IS NULL)
  OR ("source" = 'DATA_TABLE'  AND "data_table_id" IS NOT NULL AND "tool_definition_id" IS NULL AND "mcp_server_connection_id" IS NULL AND "integration_instance_id" IS NULL AND "document_template_id" IS NULL AND "code_tool_definition_id" IS NULL)
  OR ("source" IN ('NATIVE','RAG') AND "tool_definition_id" IS NULL AND "mcp_server_connection_id" IS NULL AND "integration_instance_id" IS NULL AND "document_template_id" IS NULL AND "code_tool_definition_id" IS NULL AND "data_table_id" IS NULL)
);

-- One grant per (agent, table), like the other per-target sources.
CREATE UNIQUE INDEX "ats_data_table_uq" ON "agent_tool_selections" ("agent_id", "data_table_id") WHERE "source" = 'DATA_TABLE';

COMMIT;
