-- Whether a late voice note's row was decided owed at its first actual reading (issue #1979): true
-- once that reading, live, by the drain or by the recovery, found the route to be the elected reader
-- that ingests and put the row back for the recovery. Null until then, read as "never read", so a
-- recovery's first replay of a row that died before its reading still asks the election, once.
-- Nullable, with no default and no backfill.
ALTER TABLE "chatwoot_webhook_deliveries" ADD COLUMN "late_media_owed" BOOLEAN;
