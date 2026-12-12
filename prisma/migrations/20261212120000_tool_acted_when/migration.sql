-- How an HTTP tool's response says the call acted, for a turn review rule. Null: the tool says nothing.
ALTER TABLE "tool_definitions" ADD COLUMN "acted_when" JSONB;
