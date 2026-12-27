-- AlterTable
ALTER TABLE "conversations" ADD COLUMN "out_of_hours_message_id" INTEGER,
ADD COLUMN "out_of_hours_agent_id" BIGINT;
