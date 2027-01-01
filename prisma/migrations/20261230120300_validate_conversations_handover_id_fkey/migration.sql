-- The foreign key `20261230120000_conversation_handovers` added NOT VALID, checked here, after that
-- transaction committed: VALIDATE CONSTRAINT lets `conversations` be read and written meanwhile. Alone in
-- its file, like every statement here that must not share a transaction.
ALTER TABLE "conversations" VALIDATE CONSTRAINT "conversations_handover_id_fkey";
