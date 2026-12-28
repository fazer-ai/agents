-- The option the customer tapped last on a proactive message, and the failed runs that gave way to
-- another one (docs/proactive-messages.md, "A tap withdrawn while its action runs"). Additive: nullable columns with
-- no default, so no row is rewritten and an earlier release keeps writing without them.
--
-- One table per transaction: the previous release locks a tap and then its dispatch, and a deadlock
-- would leave this file marked as failed. Every statement can run again after a deploy stopped halfway.
BEGIN;
ALTER TABLE "proactive_dispatches"
    ADD COLUMN IF NOT EXISTS "last_tap_message_id" INTEGER,
    ADD COLUMN IF NOT EXISTS "last_tap_option" TEXT;
COMMIT;

BEGIN;
ALTER TABLE "proactive_taps"
    ADD COLUMN IF NOT EXISTS "gave_way_at" TIMESTAMP(3);
COMMIT;
