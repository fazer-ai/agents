-- Tables of rows an operator defines (docs/data-tables.md). Additive: two new tables, nothing
-- existing is touched. A row's key to its table carries the tenant, so no row can name a table of
-- another workspace.
BEGIN;

CREATE TABLE "data_tables" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "columns" JSONB NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "data_tables_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "data_table_rows" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "data_table_id" BIGINT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "search" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "data_table_rows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "data_tables_tenant_id_name_key" ON "data_tables"("tenant_id", "name");
CREATE UNIQUE INDEX "data_tables_tenant_id_slug_key" ON "data_tables"("tenant_id", "slug");
CREATE UNIQUE INDEX "data_tables_tenant_id_id_key" ON "data_tables"("tenant_id", "id");
CREATE INDEX "data_table_rows_tenant_id_data_table_id_id_idx" ON "data_table_rows"("tenant_id", "data_table_id", "id");

ALTER TABLE "data_tables" ADD CONSTRAINT "data_tables_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "data_table_rows" ADD CONSTRAINT "data_table_rows_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "data_table_rows" ADD CONSTRAINT "data_table_rows_tenant_id_data_table_id_fkey" FOREIGN KEY ("tenant_id", "data_table_id") REFERENCES "data_tables"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "data_tables" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "data_tables" FORCE ROW LEVEL SECURITY;
ALTER TABLE "data_table_rows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "data_table_rows" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "data_tables"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
CREATE POLICY tenant_isolation ON "data_table_rows"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['data_tables', 'data_table_rows'] LOOP
    EXECUTE format(
      'CREATE POLICY fleet_super_admin ON %I TO %I USING (true) WITH CHECK (true)',
      v_table, v_fleet);
  END LOOP;
END $$;

COMMIT;
