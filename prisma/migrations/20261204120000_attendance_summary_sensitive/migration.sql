-- Whether a memory summary was written from a stretch that held a sensitive tool's call or result,
-- so the memory head rebuilt from it later stays marked. A constant default: a catalog change only.
ALTER TABLE "attendance_summaries" ADD COLUMN "sensitive" BOOLEAN NOT NULL DEFAULT false;
