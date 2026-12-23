-- The pass that gives away the conversations of an agent that stopped answering an inbox (issue #2110). Add-value only: the value is first used by application code, never by this file.
ALTER TYPE "SchedulerJobKind" ADD VALUE 'HELD_CONVERSATIONS';
