-- What the final look at a held conversation reads (issue #2110): the message the agent chose not to answer, the message the conversation was opened for the team on, and a turn cut after it had acted outside.
ALTER TABLE "conversations" ADD COLUMN "silenced_message_id" INTEGER,
ADD COLUMN "opened_for_team_message_id" INTEGER,
ADD COLUMN "cut_after_action" BOOLEAN NOT NULL DEFAULT false;
