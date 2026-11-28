-- The job that sends a media quarantine's handoff, private note and critical alert
-- (docs/media-quarantine.md). Alone in its file: a value added with ADD VALUE cannot be used in the
-- migration that adds it (.claude/rules/prisma.md).
ALTER TYPE "SchedulerJobKind" ADD VALUE 'MEDIA_QUARANTINE_RESPONSE';
