-- Nothing reads the dashboard's kept days since v1.56.0 (docs/dashboard.md): this stops the writes and
-- empties the two tables. They are dropped in the next release, not here, because the earlier release
-- serves while this runs and must not find a table missing.
--
-- The triggers go before their functions, which Postgres refuses to drop while a trigger calls them.
-- One transaction per table: the drop of a trigger locks its table against every write, and holding two
-- of them would deadlock with a transaction of the earlier release that takes them in another order.
-- Stopped between two of these, the database is still whole, and the file runs again from the top.
BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty" ON "approval_queue_items";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty" ON "conversations";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty_update" ON "detached_threads";
DROP TRIGGER IF EXISTS "dashboard_dirty_delete" ON "detached_threads";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty" ON "execution_logs";
DROP TRIGGER IF EXISTS "dashboard_dirty_swept_transfer" ON "execution_logs";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty" ON "inboxes";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty" ON "llm_usage";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty_tenant_gone" ON "tenants";
COMMIT;

BEGIN;
DROP TRIGGER IF EXISTS "dashboard_dirty_tenant_alive" ON "dashboard_dirty";
COMMIT;

BEGIN;
DROP FUNCTION IF EXISTS dashboard_dirty_suggestion();
DROP FUNCTION IF EXISTS dashboard_dirty_conversation();
DROP FUNCTION IF EXISTS dashboard_dirty_detached_thread();
DROP FUNCTION IF EXISTS dashboard_dirty_row();
DROP FUNCTION IF EXISTS dashboard_dirty_inbox();
DROP FUNCTION IF EXISTS dashboard_dirty_tenant_gone();
DROP FUNCTION IF EXISTS dashboard_dirty_tenant_alive();
COMMIT;

BEGIN;
TRUNCATE TABLE "dashboard_dirty";
COMMIT;

BEGIN;
TRUNCATE TABLE "dashboard_days";
COMMIT;
