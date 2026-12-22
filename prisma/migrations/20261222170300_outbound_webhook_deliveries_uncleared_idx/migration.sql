-- CreateIndex
-- What the content retention walks (docs/logs.md): the rows of one integration or subscription that still
-- have their content. Partial, which Prisma cannot model, so it lives here and not in schema.prisma.
--
-- CONCURRENTLY because every row already here enters the index and `migrate deploy` runs with the old
-- container still serving: a plain build takes SHARE and holds every insert for the whole scan. The DROP
-- clears what an interrupted build left (.claude/rules/prisma.md); the next migration asserts the catalog.
DROP INDEX IF EXISTS "outbound_webhook_deliveries_uncleared_idx";
CREATE INDEX CONCURRENTLY "outbound_webhook_deliveries_uncleared_idx" ON "outbound_webhook_deliveries"("subscription_id", "created_at") WHERE "content_cleared_at" IS NULL;
