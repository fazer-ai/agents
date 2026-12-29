-- The dashboard's kept days, which nothing reads since v1.56.0 and nothing writes since
-- `20261228100000_stop_kept_days_writes`: both tables go, in one transaction.
--
-- `dashboard_days` references `tenants`, so its drop locks `tenants` too, after its own table. A
-- workspace being deleted takes the two in the other order, through the cascade, and the two would
-- deadlock: `tenants` is locked first.
--
-- The earlier release serves meanwhile, and whoever asks for a table this waits for waits behind it. An
-- insert with a workspace gives up at 4.75 s, and a model call or a log line is lost. So each wait lasts
-- 250 ms at most, and after one that ran out everything is let go for a second.
--
-- After 45 s it leaves both tables and succeeds. The new release boots only once this ends, and a
-- container stopped for a boot that takes too long leaves the migration unfinished, which keeps every
-- later boot from starting. Two empty tables that nothing uses cost nothing.
DO $$
DECLARE
  give_up timestamptz := clock_timestamp() + interval '45 seconds';
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '250ms';
      LOCK TABLE "tenants" IN ACCESS EXCLUSIVE MODE;
      DROP TABLE IF EXISTS "dashboard_dirty", "dashboard_days";
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() >= give_up THEN
        RAISE WARNING 'dashboard_dirty and dashboard_days were not dropped: a transaction kept "tenants" or one of them locked for 45 s. They are empty and unused.';
        EXIT;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;
