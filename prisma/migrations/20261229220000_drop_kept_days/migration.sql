-- The dashboard's kept days, which nothing reads since v1.56.0 and nothing writes since
-- `20261228100000_stop_kept_days_writes`: both tables go, in one transaction.
--
-- `dashboard_days` references `tenants`, so its drop locks `tenants` too, after its own table. A
-- workspace being deleted takes the two in the other order, through the cascade, and the two would
-- deadlock: `tenants` is locked first.
--
-- The earlier release serves meanwhile, and whoever asks for a table this waits for waits behind it. An
-- insert with a workspace gives up at 4.75 s, and a model call or a log line is lost. So each wait lasts
-- 250 ms at most, and after one that ran out everything is let go for a second. It does not give up on
-- its own: a migration that fails keeps the next boot from starting.
DO $$
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '250ms';
      LOCK TABLE "tenants" IN ACCESS EXCLUSIVE MODE;
      DROP TABLE IF EXISTS "dashboard_dirty", "dashboard_days";
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;
