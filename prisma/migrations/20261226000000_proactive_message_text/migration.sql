-- The text a proactive message sends on an inbox that needs no approved template. Null on a
-- definition that carries a template.
ALTER TABLE "proactive_message_definitions" ADD COLUMN "text" TEXT;
