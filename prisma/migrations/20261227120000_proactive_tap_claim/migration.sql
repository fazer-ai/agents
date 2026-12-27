-- Who is running a tap's action, how the run ended before its text goes out, and whether the action
-- closed the conversation (docs/proactive-messages.md, "A tap cut short"). Additive: nullable columns
-- with no default, so no row is rewritten and an earlier release keeps writing without them.
ALTER TABLE "proactive_taps"
    ADD COLUMN "claimed_by" UUID,
    ADD COLUMN "claimed_at" TIMESTAMP(3),
    ADD COLUMN "ran_ok" BOOLEAN,
    ADD COLUMN "answer_send_id" TEXT,
    ADD COLUMN "closed_at" TIMESTAMP(3);
