-- What the final look at a held conversation reads (issue #2110): the message a turn settled (so far only by choosing not to answer it), the message the conversation was opened for the team on, and a turn cut after it had acted outside or told the customer to wait.
ALTER TABLE "conversations" ADD COLUMN "settled_message_id" INTEGER,
ADD COLUMN "opened_for_team_message_id" INTEGER,
ADD COLUMN "cut_after_action" BOOLEAN NOT NULL DEFAULT false;
