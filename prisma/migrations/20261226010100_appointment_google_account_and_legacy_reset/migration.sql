-- Two more columns on the appointment record, on top of 20261226010000 (which added `contact_id`,
-- `confirmed_at` and `credential_ref`).
--
-- `google_account`: the Google account that booked the record (the credential's verified email,
-- lowercased). A reconnect through OAuth can put another account under the same credential, and
-- `primary` is another calendar under another account, so the tools reach a record only through the
-- account it names. Records from before stay NULL and take the account of the first call that reads
-- their event.
--
-- `google_subject`: the same account's stable Google id (the id_token's `sub`), which a Workspace
-- admin renaming the account's email does not change. When both the record and the caller have one,
-- the account is matched by it; otherwise by the email, as before.
--
-- `legacy_reset_at`: a Google Calendar record the previous release closed while its start was still
-- ahead. That release closed a record two ways: a cancel, which also DELETED the Google event, and
-- /reset, which left the event standing and the customer still reaching it by its private property.
-- Only Google can tell them apart, so they are marked here and the Calendar tools settle each one the
-- first time the customer's calls read its event (docs/integrations.md, "Google Calendar"). After a
-- rollback and roll forward the marking runs again bounded to the rollback (docs/deploy.md, which
-- swaps the bound below for the rollback's two instants), and a mark already set is left as it is.
--
-- Additive and safe to run on a database that already has 20261226010000: nothing here touches what
-- that migration created. One transaction, because the marking lifts FORCE on the table it writes.
BEGIN;

ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "google_account" TEXT;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "google_subject" TEXT;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "legacy_reset_at" TIMESTAMP(3);

ALTER TABLE "appointments" NO FORCE ROW LEVEL SECURITY;

-- Only what the previous release closed: before the ownership migration finished, since the code
-- that needs it serves only after that. A record this release closed (a customer's cancel, or an
-- event Google did not find under another account) must not be marked, or its unchanged event
-- would reopen it. Both migrations in one deploy leave the two instants a moment apart; with no
-- row for it (a database not built by `migrate deploy`), this migration's own start stands in.
-- `cancelled_at` holds UTC with no zone, so the bound is read in UTC.
--
-- The history is read only when its table exists: `migrate dev` replays this file into a shadow
-- database that has none, and naming a missing table fails the whole statement, COALESCE or not. A
-- branch PL/pgSQL never enters is never planned, so the name is not looked up there.
DO $$
DECLARE
  marked_before timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  IF to_regclass('_prisma_migrations') IS NOT NULL THEN
    SELECT COALESCE(min("finished_at") AT TIME ZONE 'UTC', marked_before)
      INTO marked_before
      FROM "_prisma_migrations"
     WHERE "migration_name" = '20261226010000_appointment_owner_and_google_mcp_calls'
       AND "finished_at" IS NOT NULL
       AND "rolled_back_at" IS NULL;
  END IF;

  UPDATE "appointments"
  SET "legacy_reset_at" = "cancelled_at"
  WHERE "provider" = 'google_calendar'
    AND "cancelled_at" IS NOT NULL
    AND "legacy_reset_at" IS NULL
    AND "start_at" > now()
    AND "cancelled_at" < marked_before;
END $$;

ALTER TABLE "appointments" FORCE ROW LEVEL SECURITY;

COMMIT;
