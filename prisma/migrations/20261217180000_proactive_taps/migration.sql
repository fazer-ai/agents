-- The taps on a proactive message's options (docs/proactive-messages.md): one row per tapped message,
-- and the run key that lets each option of a dispatch run its fixed action at most once. Additive: one
-- new table, nothing existing is touched.
BEGIN;

CREATE TABLE "proactive_taps" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "dispatch_id" BIGINT NOT NULL,
    "chatwoot_instance_id" BIGINT NOT NULL,
    "chatwoot_message_id" INTEGER NOT NULL,
    "option_index" INTEGER NOT NULL,
    "option_text" TEXT NOT NULL,
    "behavior" TEXT NOT NULL,
    "run_key" TEXT,
    "outcome" TEXT NOT NULL,
    "tool_name" TEXT,
    "detail" TEXT,
    "reply_text" TEXT,
    "answer_text" TEXT,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "proactive_taps_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "proactive_taps_run_key_key" ON "proactive_taps"("run_key");
CREATE UNIQUE INDEX "proactive_taps_tenant_id_chatwoot_instance_id_chatwoot_message_id_key" ON "proactive_taps"("tenant_id", "chatwoot_instance_id", "chatwoot_message_id");
CREATE INDEX "proactive_taps_dispatch_id_created_at_idx" ON "proactive_taps"("dispatch_id", "created_at");

ALTER TABLE "proactive_taps" ADD CONSTRAINT "proactive_taps_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "proactive_taps" ADD CONSTRAINT "proactive_taps_dispatch_id_fkey" FOREIGN KEY ("dispatch_id") REFERENCES "proactive_dispatches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "proactive_taps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "proactive_taps" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "proactive_taps"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "proactive_taps" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
