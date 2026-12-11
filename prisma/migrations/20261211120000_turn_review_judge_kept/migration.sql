-- The turn review's model reviewer (`guardrails.turnReview.judge`) is off by default (issue #1877):
-- switching the review on runs the operator's rules alone. Under the previous default an agent whose
-- review is switched on with no `judge` stored ran the reviewer, and on upgrade it would lose it
-- without anyone choosing that. This file writes `judge: true` into those blocks, so they keep
-- reviewing as before, and the operator can switch it off on the Guardrails tab.
--
-- WHO GETS IT: every agent whose `turnReview` object has `enabled` set to JSON true and no `judge`
-- key, whatever `guardrails.enabled` says (the review was configured on, and switching the
-- guardrails back on resumes it as it was). A block switched off never reviewed anything, so it
-- reads the new default when it is switched on. Only the `judge` key is written, and the WHERE
-- makes a second run a no-op.
--
-- `updated_at` moves on every row written: an editor opened before the upgrade sends the block it
-- loaded, and the stale-save check answers it with a conflict instead of letting the save drop the
-- reviewer.
--
-- One transaction, because the RLS lift below must not outlive a failure: FORCE ROW LEVEL SECURITY
-- binds the table owner too, so the UPDATE would otherwise reach zero rows.
-- `tests/prisma/turn-review-judge-migration.test.ts` asks for this file by name.

BEGIN;

ALTER TABLE "agents" NO FORCE ROW LEVEL SECURITY;

UPDATE "agents"
SET "updated_at" = NOW(),
    "settings" = jsonb_set("settings", '{guardrails,turnReview,judge}', 'true'::jsonb)
WHERE jsonb_typeof("settings" #> '{guardrails,turnReview}') = 'object'
  AND ("settings" #> '{guardrails,turnReview,enabled}') = 'true'::jsonb
  AND NOT ("settings" #> '{guardrails,turnReview}') ? 'judge';

ALTER TABLE "agents" FORCE ROW LEVEL SECURITY;

COMMIT;
