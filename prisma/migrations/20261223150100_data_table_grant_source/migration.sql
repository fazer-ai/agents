-- The grant source of a data table (docs/data-tables.md). Alone in its file: a value added with ADD
-- VALUE cannot be used in the migration that adds it (.claude/rules/prisma.md).
ALTER TYPE "AgentToolSource" ADD VALUE 'DATA_TABLE';
