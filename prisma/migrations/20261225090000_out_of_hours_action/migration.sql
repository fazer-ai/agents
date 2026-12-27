-- An agent that already has business hours starts opening for the team the conversations that receive
-- a message while closed, and the configuration warnings say so until somebody confirms or changes it
-- (`outOfHoursUnconfirmed`; docs/chatwoot.md, "Messages received out of hours"). An agent with no
-- schedule keeps no value: absent reads as "answer at the opening", which is what it does the day
-- somebody gives it a schedule.
--
-- `updated_at` is left alone, since nobody edited these agents. FORCE ROW LEVEL SECURITY binds the
-- table owner, so it is lifted for the update and put back, inside the file's own transaction.
BEGIN;

ALTER TABLE "agents" NO FORCE ROW LEVEL SECURITY;

UPDATE "agents"
SET "settings" = jsonb_set(
  CASE WHEN jsonb_typeof("settings") = 'object' THEN "settings" ELSE '{}'::jsonb END,
  '{availability}',
  (CASE
    WHEN jsonb_typeof("settings" -> 'availability') = 'object' THEN "settings" -> 'availability'
    ELSE '{}'::jsonb
  END) || '{"outOfHoursAction": "open_for_team", "outOfHoursUnconfirmed": true}'::jsonb
)
WHERE "business_hours_id" IS NOT NULL
  AND ("settings" #> '{availability,outOfHoursAction}') IS NULL;

ALTER TABLE "agents" FORCE ROW LEVEL SECURITY;

COMMIT;
