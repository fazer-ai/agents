-- A person's "always allow" for a Google MCP tool, answered in the credential's screen, and the test
-- event that answering creates, kept until it is gone from the calendar. A row with no
-- `approved_at` only says that Google refused that tool. New tables only.
BEGIN;

CREATE TABLE "google_tool_approvals" (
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

CREATE UNIQUE INDEX "google_tool_approvals_tenant_id_vault_entry_id_tool_oauth_c_key" ON "google_tool_approvals"("tenant_id", "vault_entry_id", "tool", "oauth_client_id", "account_key");
ALTER TABLE "google_tool_approvals" ADD CONSTRAINT "google_tool_approvals_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "google_tool_approvals" ADD CONSTRAINT "google_tool_approvals_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "google_tool_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_tool_approvals" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "google_tool_approvals"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "google_tool_approvals" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

CREATE TABLE "google_approval_events" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "vault_entry_id" BIGINT NOT NULL,
    "code" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "calendar_id" TEXT NOT NULL,
    "event_id" TEXT,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "google_subject" TEXT,
    "google_account" TEXT,
    "oauth_client_id" TEXT NOT NULL,
    "approves_tool" TEXT,
    "clicked_at" TIMESTAMP(3),
    "refused_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "google_approval_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "google_approval_events_tenant_id_vault_entry_id_code_key" ON "google_approval_events"("tenant_id", "vault_entry_id", "code");
ALTER TABLE "google_approval_events" ADD CONSTRAINT "google_approval_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "google_approval_events" ADD CONSTRAINT "google_approval_events_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "google_approval_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_approval_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "google_approval_events"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "google_approval_events" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
