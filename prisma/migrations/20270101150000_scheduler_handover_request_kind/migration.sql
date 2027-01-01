-- The job that finishes a handover a person asked for, when the process that started it did not. Add-value only: the value is first used by application code, never by this file.
ALTER TYPE "SchedulerJobKind" ADD VALUE 'HANDOVER_REQUEST';
