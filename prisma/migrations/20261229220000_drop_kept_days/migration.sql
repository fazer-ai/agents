-- The dashboard's kept days, which nothing reads since v1.56.0 and nothing writes since
-- `20261228100000_stop_kept_days_writes`: both tables go.
--
-- `dashboard_days` references `tenants`, so its drop locks `tenants` too, after its own table. A
-- workspace being deleted takes the two in the other order, through the cascade, and the two would
-- deadlock: `tenants` is locked first. It is not in the other table's transaction, which does not need it.
BEGIN;
DROP TABLE IF EXISTS "dashboard_dirty";
COMMIT;

BEGIN;
LOCK TABLE "tenants" IN ACCESS EXCLUSIVE MODE;
DROP TABLE IF EXISTS "dashboard_days";
COMMIT;
