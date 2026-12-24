-- The Agent Bot ids of agents deleted since, which Chatwoot may still name as the holder of a conversation (issue #2110).
ALTER TABLE "chatwoot_instances" ADD COLUMN "retired_bot_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
