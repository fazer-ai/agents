-- The reply owed to a customer who wrote out of hours, sent when the agent's schedule opens. Add-value
-- only: the value is first used by application code, never by this file.
ALTER TYPE "SchedulerJobKind" ADD VALUE 'RESUME_AT_OPENING';
