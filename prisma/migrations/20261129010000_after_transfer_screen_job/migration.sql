-- The job that screens a customer's message on a conversation already handed to the team (issue
-- #1893). Alone in its file: a value added with ADD VALUE cannot be used in the migration that adds it.
ALTER TYPE "SchedulerJobKind" ADD VALUE 'AFTER_TRANSFER_SCREEN';
