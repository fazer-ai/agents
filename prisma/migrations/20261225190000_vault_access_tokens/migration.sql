-- A vault credential that obtains its own token: the readable settings of the request on the entry,
-- and the token itself in a table of its own, so a renewal never writes the row an operator edits.
--
-- Wrapped in a transaction: a failure between the CREATE TABLE and the FORCE ROW LEVEL SECURITY
-- would leave a tenant-scoped table that does not bind its own owner.
BEGIN;

ALTER TABLE "vault_entries" ADD COLUMN "oauth" JSONB;

CREATE TABLE "vault_access_tokens" (
    "vault_entry_id" BIGINT NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "token" TEXT,
    "obtained_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "lease_id" TEXT,
    "lease_until" TIMESTAMP(3),
    "error_code" TEXT,
    "error_status" INTEGER,
    "error_oauth" TEXT,
    "error_at" TIMESTAMP(3),

    CONSTRAINT "vault_access_tokens_pkey" PRIMARY KEY ("vault_entry_id")
);

CREATE INDEX "vault_access_tokens_tenant_id_idx" ON "vault_access_tokens"("tenant_id");

ALTER TABLE "vault_access_tokens" ADD CONSTRAINT "vault_access_tokens_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vault_access_tokens" ADD CONSTRAINT "vault_access_tokens_vault_entry_id_fkey" FOREIGN KEY ("vault_entry_id") REFERENCES "vault_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vault_access_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "vault_access_tokens" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "vault_access_tokens"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "vault_access_tokens" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
