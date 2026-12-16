-- The follow-up's silence starts again when the conversation comes into the bot's hands (issue #2028).
-- Time a person held the conversation is not silence the bot can chase, and counting it fired every
-- overdue step of the ladder within a minute of the hand-back. The move is stamped here, on the row,
-- because several writers make it (the mirror, the live reconcile, the takeover's revert) and a stamp
-- in one of them would miss the others. "The bot's hands" is the sweep's own selection: `pending`, and
-- no person assigned. A row born that way is not a move, so INSERT is left alone.
BEGIN;

ALTER TABLE "conversations" ADD COLUMN "silence_reset_at" TIMESTAMP(3);

CREATE OR REPLACE FUNCTION conversation_silence_reset_on_bot_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'pending' AND NEW.assignee_type IS DISTINCT FROM 'User'
     AND NOT (OLD.status = 'pending' AND OLD.assignee_type IS DISTINCT FROM 'User') THEN
    NEW.silence_reset_at := GREATEST(NEW.silence_reset_at, now() AT TIME ZONE 'UTC');
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER conversations_silence_reset_on_bot_hold
  BEFORE UPDATE OF status, assignee_type ON "conversations"
  FOR EACH ROW EXECUTE FUNCTION conversation_silence_reset_on_bot_hold();

COMMIT;
