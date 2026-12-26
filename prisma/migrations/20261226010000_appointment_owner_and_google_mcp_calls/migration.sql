-- The Calendar tools decide who owns an appointment by the local record instead of a private
-- property on the Google event: Google's Calendar MCP server neither writes nor filters by one.
-- So each record names its contact, and keeps the attendance confirmation that used to live on the
-- event. It also names the credential that booked it, since `primary` is another calendar under another
-- Google account: the tools reach a record only through that credential. Records from before stay NULL,
-- reached by any credential until one reads their event.
--
-- No backfill of `contact_id`: the previous release still writes while this runs, so what it wrote
-- after would stay without one. The tools fill it when they read (record.ts, ofContact).
--
-- Plus a per-credential, per-day count of the calls made to Google's MCP servers.
--
-- Each transaction holds at most one table that the previous release uses: its follow-up sweep reads
-- `conversations` and `appointments` in one statement, and a deadlock would leave this file marked as
-- failed. Every one is written out, because statements left outside a BEGIN keep their locks together.
-- Every statement can run again: a deploy stopped halfway leaves the first transactions done and the
-- migration marked as failed, and the file then runs from the top.
BEGIN;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "contact_id" BIGINT,
ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "credential_ref" TEXT;
COMMIT;

BEGIN;
CREATE INDEX IF NOT EXISTS "appointments_tenant_id_contact_id_idx" ON "appointments"("tenant_id", "contact_id");
COMMIT;

-- The table is never seen without its policies.
BEGIN;

CREATE TABLE IF NOT EXISTS "google_mcp_call_counts" (
    "tenant_id" BIGINT NOT NULL,
    "vault_entry_id" BIGINT NOT NULL,
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "write_blocked_at" TIMESTAMP(3),
    "write_block_cause" TEXT,
    "write_ok_at" TIMESTAMP(3),
    "access_failed_at" TIMESTAMP(3),
    "access_failure" TEXT,
    "access_ok_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "google_mcp_call_counts_pkey" PRIMARY KEY ("tenant_id","vault_entry_id","day")
);

ALTER TABLE "google_mcp_call_counts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_mcp_call_counts" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON "google_mcp_call_counts";
CREATE POLICY tenant_isolation ON "google_mcp_call_counts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  DROP POLICY IF EXISTS fleet_super_admin ON "google_mcp_call_counts";
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "google_mcp_call_counts" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;

BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'google_mcp_call_counts_tenant_id_fkey') THEN
    ALTER TABLE "google_mcp_call_counts" ADD CONSTRAINT "google_mcp_call_counts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;

BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'google_mcp_call_counts_vault_entry_id_fkey') THEN
    ALTER TABLE "google_mcp_call_counts" ADD CONSTRAINT "google_mcp_call_counts_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;
