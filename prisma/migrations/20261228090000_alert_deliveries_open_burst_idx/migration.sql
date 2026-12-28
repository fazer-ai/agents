-- CreateIndex
-- What the burst coalescing of alerts reads on every alert: the channel's delivery still PENDING, with no
-- cause key. Without it each alert walks every delivery the channel has, since under the tenant policy
-- the status reaches an index only through a partial one (docs/tenancy.md). Partial, so it holds only the
-- rows waiting to be sent. Prisma cannot model a partial index, so it lives here.
--
-- CONCURRENTLY because `migrate deploy` runs in the NEW container with the OLD one still serving, and a
-- plain build blocks every insert for the whole scan. Not unique, so always buildable. The DROP clears
-- what an interrupted build left; the next migration asserts the catalog.
DROP INDEX IF EXISTS "alert_deliveries_open_burst_idx";
CREATE INDEX CONCURRENTLY "alert_deliveries_open_burst_idx" ON "alert_deliveries"("channel_id") WHERE "status" = 'PENDING' AND "cause_key" IS NULL;
