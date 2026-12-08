-- Custom tool renames and native name reservations (src/modules/tool-definitions/rename.ts and
-- reserve-native-names.ts). `tool_renames` is what the import and the playground resolve an old name
-- through; `native_tool_name_reservations` marks, per tenant, the native names whose custom tools the
-- boot has already moved, so adding a native to the catalog needs no migration.
--
-- The renames the earlier `*_rename_http_tools_named_after_natives` migrations made are copied from
-- the audit lines they wrote (`tool.renamed_by_upgrade`), with the names as stored then. No
-- reservation is written here: the boot applies each name once, and a name already moved off finds
-- nothing to move.
--
-- FORCE ROW LEVEL SECURITY binds the table owner, so `audit_logs` and `tool_renames` are lifted for
-- the copy and put back, inside the file's own transaction.
BEGIN;

CREATE TABLE "tool_renames" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "kind" TEXT NOT NULL,
    "tool_id" BIGINT NOT NULL,
    "from_name" TEXT NOT NULL,
    "to_name" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tool_renames_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "native_tool_name_reservations" (
    "tenant_id" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "applied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "native_tool_name_reservations_pkey" PRIMARY KEY ("tenant_id","name")
);

CREATE INDEX "tool_renames_tenant_id_from_name_idx" ON "tool_renames"("tenant_id", "from_name");

ALTER TABLE "tool_renames" ADD CONSTRAINT "tool_renames_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "native_tool_name_reservations" ADD CONSTRAINT "native_tool_name_reservations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tool_renames" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tool_renames" FORCE ROW LEVEL SECURITY;
ALTER TABLE "native_tool_name_reservations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "native_tool_name_reservations" FORCE ROW LEVEL SECURITY;

ALTER TABLE "audit_logs" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "tool_renames" NO FORCE ROW LEVEL SECURITY;

INSERT INTO "tool_renames" (tenant_id, kind, tool_id, from_name, to_name, reason, created_at)
SELECT a.tenant_id,
       CASE WHEN a.target LIKE 'code\_tool:%' THEN 'code' ELSE 'http' END,
       substring(a.target FROM ':([0-9]+)$')::bigint,
       a."before" ->> 'name',
       a."after" ->> 'name',
       'upgrade',
       a.created_at
  FROM "audit_logs" a
 WHERE a.action = 'tool.renamed_by_upgrade'
   AND a.tenant_id IS NOT NULL
   AND a.target ~ '^(tool|code_tool):[0-9]+$'
   AND a."before" ->> 'name' IS NOT NULL
   AND a."after" ->> 'name' IS NOT NULL
 ORDER BY a.id;

ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "tool_renames" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "tool_renames"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
CREATE POLICY tenant_isolation ON "native_tool_name_reservations"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "tool_renames" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "native_tool_name_reservations" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
