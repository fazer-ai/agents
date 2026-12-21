-- Two more columns on the appointment record, on top of 20261220180000 (which added `contact_id`,
-- `confirmed_at` and `credential_ref`).
--
-- `google_account`: the Google account that booked the record (the credential's verified email,
-- lowercased). A reconnect through OAuth can put another account under the same credential, and
-- `primary` is another calendar under another account, so the tools reach a record only through the
-- account it names. Records from before stay NULL and take the account of the first call that reads
-- their event.
--
-- `legacy_reset_at`: a Google Calendar record the previous release closed while its start was still
-- ahead. That release closed a record two ways: a cancel, which also DELETED the Google event, and
-- /reset, which left the event standing and the customer still reaching it by its private property.
-- Only Google can tell them apart, so they are marked here and the Calendar tools settle each one the
-- first time the customer's calls read its event (docs/integrations.md, "Google Calendar"). After a
-- rollback and roll forward the marking runs again bounded to the rollback (docs/deploy.md), and a
-- mark already set is left as it is.
--
-- Additive and safe to run on a database that already has 20261220180000: nothing here touches what
-- that migration created. One transaction, because the marking lifts FORCE on the table it writes.
BEGIN;

ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "google_account" TEXT;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "legacy_reset_at" TIMESTAMP(3);

ALTER TABLE "appointments" NO FORCE ROW LEVEL SECURITY;

UPDATE "appointments"
SET "legacy_reset_at" = "cancelled_at"
WHERE "provider" = 'google_calendar'
  AND "cancelled_at" IS NOT NULL
  AND "legacy_reset_at" IS NULL
  AND "start_at" > now();

ALTER TABLE "appointments" FORCE ROW LEVEL SECURITY;

COMMIT;
