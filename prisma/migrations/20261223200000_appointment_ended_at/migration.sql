-- When Google confirmed that the event of a standing appointment ended, or is on none of the calendars
-- the integration reads. Until then the lists keep looking for it, since the team may have moved it to
-- a later time or to another calendar. Moving the appointment clears it.
ALTER TABLE "appointments" ADD COLUMN "ended_at" TIMESTAMP(3);
