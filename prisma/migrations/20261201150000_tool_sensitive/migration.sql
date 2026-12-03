-- A per-tool switch that keeps an HTTP or code tool's arguments and result out of the
-- flow log and Langfuse. A constant default, so each ADD COLUMN is a catalog change only.
ALTER TABLE "tool_definitions" ADD COLUMN "sensitive" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "code_tool_definitions" ADD COLUMN "sensitive" BOOLEAN NOT NULL DEFAULT false;
