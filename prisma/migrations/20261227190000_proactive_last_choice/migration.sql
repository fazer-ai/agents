-- The option the customer tapped last on a proactive message, and the failed runs that gave way to
-- another one (docs/proactive-messages.md, "A tap withdrawn while its action runs"). Additive: nullable columns with
-- no default, so no row is rewritten and an earlier release keeps writing without them.
ALTER TABLE "proactive_dispatches"
    ADD COLUMN "last_tap_message_id" INTEGER,
    ADD COLUMN "last_tap_option" TEXT;
ALTER TABLE "proactive_taps"
    ADD COLUMN "gave_way_at" TIMESTAMP(3);
