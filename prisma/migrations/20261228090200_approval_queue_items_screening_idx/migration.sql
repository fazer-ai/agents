-- CreateIndex
-- What opening the approval queue asks first: the proposals still in SCREENING, to release the ones
-- whose review will never finish. Without it that walks every suggestion the tenant ever had, since under
-- the tenant policy the status reaches an index only through a partial one (docs/tenancy.md). Prisma
-- cannot model a partial index, so it lives here.
--
-- CONCURRENTLY for the reason in 20261228090000_alert_deliveries_open_burst_idx, and the DROP too. The
-- next migration asserts the catalog.
DROP INDEX IF EXISTS "approval_queue_items_screening_idx";
CREATE INDEX CONCURRENTLY "approval_queue_items_screening_idx" ON "approval_queue_items"("tenant_id") WHERE "status" = 'SCREENING';
