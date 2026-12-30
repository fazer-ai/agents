-- CreateIndex
-- What the foreign key asks when a handover is deleted: without it, each one reads every conversation.
-- Partial, because almost every conversation has none. Prisma cannot model a partial index, so it lives
-- here.
--
-- CONCURRENTLY because `migrate deploy` runs in the NEW container with the OLD one still serving. Not
-- unique, so always buildable. The DROP clears what an interrupted build left, and the next migration
-- asserts the catalog.
DROP INDEX IF EXISTS "conversations_handover_id_idx";
CREATE INDEX CONCURRENTLY "conversations_handover_id_idx" ON "conversations"("handover_id") WHERE "handover_id" IS NOT NULL;
