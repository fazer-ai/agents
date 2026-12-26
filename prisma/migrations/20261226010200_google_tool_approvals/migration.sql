-- A person's "always allow" for a Google MCP tool, answered in the credential's screen. A row with no
-- `approved_at` only says that Google refused that tool. New table only. Each foreign key has a
-- transaction of its own, so none is waited for while another table is held.
-- Every statement can run again: a deploy stopped halfway leaves the first transactions done and the
-- migration marked as failed, and the file then runs from the top.
BEGIN;

CREATE TABLE IF NOT EXISTS "google_tool_approvals" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "vault_entry_id" BIGINT NOT NULL,
    "tool" TEXT NOT NULL,
    "account_key" TEXT NOT NULL,
    "oauth_client_id" TEXT NOT NULL,
    "google_subject" TEXT,
    "google_account" TEXT,
    "approved_at" TIMESTAMP(3),
    "approved_by" BIGINT,
    "last_refused_at" TIMESTAMP(3),
    "last_ok_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "google_tool_approvals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "google_tool_approvals_tenant_id_vault_entry_id_tool_oauth_c_key" ON "google_tool_approvals"("tenant_id", "vault_entry_id", "tool", "oauth_client_id", "account_key");

ALTER TABLE "google_tool_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_tool_approvals" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON "google_tool_approvals";
CREATE POLICY tenant_isolation ON "google_tool_approvals"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  DROP POLICY IF EXISTS fleet_super_admin ON "google_tool_approvals";
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "google_tool_approvals" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;

BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'google_tool_approvals_tenant_id_fkey') THEN
    ALTER TABLE "google_tool_approvals" ADD CONSTRAINT "google_tool_approvals_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;

BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'google_tool_approvals_vault_entry_id_fkey') THEN
    ALTER TABLE "google_tool_approvals" ADD CONSTRAINT "google_tool_approvals_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;
