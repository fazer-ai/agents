-- The Calendar tools decide who owns an appointment by the local record instead of a private
-- property on the Google event: Google's Calendar MCP server neither writes nor filters by one.
-- So each record names its contact, backfilled from the conversation its thread points at, and
-- keeps the attendance confirmation that used to live on the event. It also names the credential
-- and the Google account that booked it, since `primary` is another calendar under another account
-- and a reconnect can put another account under the same credential: the tools reach a record only
-- through that account. Records from before stay NULL, reached by any credential until one reads
-- their event.
--
-- Plus a per-credential, per-day count of the calls made to Google's MCP servers.
--
-- One transaction: the backfill lifts FORCE on the two tables it reads and writes, and a failure in
-- the middle must not leave either one without it (.claude/rules/prisma.md).
BEGIN;

ALTER TABLE "appointments" ADD COLUMN "contact_id" BIGINT;
ALTER TABLE "appointments" ADD COLUMN "confirmed_at" TIMESTAMP(3);
ALTER TABLE "appointments" ADD COLUMN "credential_ref" TEXT;
ALTER TABLE "appointments" ADD COLUMN "google_account" TEXT;
ALTER TABLE "appointments" ADD COLUMN "legacy_reset_at" TIMESTAMP(3);

CREATE INDEX "appointments_tenant_id_contact_id_idx" ON "appointments"("tenant_id", "contact_id");

ALTER TABLE "appointments" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "conversations" NO FORCE ROW LEVEL SECURITY;

-- The thread is `<tenant>:<chatwoot instance>:<chatwoot conversation>`. A thread that does not
-- parse, or whose conversation is gone or has no contact, keeps a NULL owner: no contact reaches it.
-- The casts sit behind a CASE because Postgres does not evaluate WHERE conjuncts in order, and the
-- digit counts keep each one inside its type: a cast that raises aborts the deploy.
UPDATE "appointments" AS a
SET "contact_id" = c."contact_id"
FROM "conversations" AS c
WHERE a."contact_id" IS NULL
  AND c."tenant_id" = a."tenant_id"
  AND c."chatwoot_instance_id" = CASE
    WHEN a."thread_id" ~ '^[0-9]{1,18}:[0-9]{1,18}:[0-9]{1,9}$'
    THEN split_part(a."thread_id", ':', 2)::bigint
  END
  AND c."chatwoot_conversation_id" = CASE
    WHEN a."thread_id" ~ '^[0-9]{1,18}:[0-9]{1,18}:[0-9]{1,9}$'
    THEN split_part(a."thread_id", ':', 3)::integer
  END
  AND c."contact_id" IS NOT NULL;

-- A Google Calendar record the previous release closed while its start was still ahead. That
-- release closed a record two ways: a cancel, which also DELETED the Google event, and /reset, which
-- left the event standing and the customer still reaching it by its private property. Only Google
-- can tell them apart, so they are marked here and the Calendar tools settle each one the first
-- time the customer's calls read its event (docs/integrations.md, "Google Calendar"). After a
-- rollback and roll forward it runs again bounded to the rollback's start (docs/deploy.md), so it
-- marks only what the earlier release closed, and a mark already set is left as it is.
UPDATE "appointments"
SET "legacy_reset_at" = "cancelled_at"
WHERE "provider" = 'google_calendar'
  AND "cancelled_at" IS NOT NULL
  AND "legacy_reset_at" IS NULL
  AND "start_at" > now();

ALTER TABLE "appointments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;

CREATE TABLE "google_mcp_call_counts" (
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

ALTER TABLE "google_mcp_call_counts" ADD CONSTRAINT "google_mcp_call_counts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "google_mcp_call_counts" ADD CONSTRAINT "google_mcp_call_counts_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "google_mcp_call_counts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_mcp_call_counts" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "google_mcp_call_counts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "google_mcp_call_counts" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
