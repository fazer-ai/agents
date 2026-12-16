-- Proactive messages an external system fires by phone (docs/proactive-messages.md): the definitions
-- an operator registers on an agent, and one row per event the receptor took. Additive: two new
-- tables, nothing existing is touched.
BEGIN;

CREATE TABLE "proactive_message_definitions" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "agent_id" BIGINT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "inbox_id" BIGINT,
    "description" TEXT NOT NULL DEFAULT '',
    "template" JSONB,
    "options" JSONB NOT NULL DEFAULT '[]',
    "answer_window_hours" INTEGER NOT NULL DEFAULT 168,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "proactive_message_definitions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "proactive_dispatches" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "integration_instance_id" BIGINT NOT NULL,
    "definition_id" BIGINT,
    "definition_key" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "inbound_delivery_id" BIGINT,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "chatwoot_instance_id" BIGINT,
    "chatwoot_conversation_id" INTEGER,
    "chatwoot_message_id" INTEGER,
    "conversation_id" BIGINT,
    "answer_until" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "content_hash" TEXT,
    "record_secret" TEXT,
    "record_armed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "proactive_dispatches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "proactive_message_definitions_tenant_id_key_key" ON "proactive_message_definitions"("tenant_id", "key");
CREATE INDEX "proactive_message_definitions_agent_id_idx" ON "proactive_message_definitions"("agent_id");
CREATE UNIQUE INDEX "proactive_dispatches_tenant_id_integration_instance_id_event_id_key" ON "proactive_dispatches"("tenant_id", "integration_instance_id", "event_id");
CREATE INDEX "proactive_dispatches_definition_id_created_at_idx" ON "proactive_dispatches"("definition_id", "created_at");
CREATE INDEX "proactive_dispatches_chatwoot_instance_id_chatwoot_message_id_idx" ON "proactive_dispatches"("chatwoot_instance_id", "chatwoot_message_id");
CREATE INDEX "proactive_dispatches_chatwoot_instance_id_chatwoot_conversation_id_status_idx" ON "proactive_dispatches"("chatwoot_instance_id", "chatwoot_conversation_id", "status");

ALTER TABLE "proactive_message_definitions" ADD CONSTRAINT "proactive_message_definitions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "proactive_message_definitions" ADD CONSTRAINT "proactive_message_definitions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "proactive_message_definitions" ADD CONSTRAINT "proactive_message_definitions_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "inboxes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "proactive_dispatches" ADD CONSTRAINT "proactive_dispatches_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "proactive_dispatches" ADD CONSTRAINT "proactive_dispatches_integration_instance_id_fkey" FOREIGN KEY ("integration_instance_id") REFERENCES "integration_instances"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "proactive_dispatches" ADD CONSTRAINT "proactive_dispatches_definition_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "proactive_message_definitions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "proactive_message_definitions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "proactive_message_definitions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "proactive_dispatches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "proactive_dispatches" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "proactive_message_definitions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
CREATE POLICY tenant_isolation ON "proactive_dispatches"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "proactive_message_definitions" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "proactive_dispatches" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

COMMIT;
