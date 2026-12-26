-- One row per Calendar create on its way to Google, written before the request and removed once its
-- answer is known and recorded. A row that stays is a create nobody knows the outcome of: while it is
-- recent, an event found at that time may be its event, so no other create takes one there.
-- New table only.
BEGIN;

CREATE TABLE "calendar_create_attempts" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "calendar_key" TEXT,
    "start_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "calendar_create_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "calendar_create_attempts_start_at_idx" ON "calendar_create_attempts"("start_at");
CREATE INDEX "calendar_create_attempts_tenant_id_created_at_idx" ON "calendar_create_attempts"("tenant_id", "created_at");
ALTER TABLE "calendar_create_attempts" ADD CONSTRAINT "calendar_create_attempts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "calendar_create_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "calendar_create_attempts" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "calendar_create_attempts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "calendar_create_attempts" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
