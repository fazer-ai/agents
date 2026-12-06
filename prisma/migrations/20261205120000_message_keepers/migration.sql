-- WHO KEEPS A MESSAGE: the one agent that reads its media and files it in the conversation's memory,
-- elected once and read by every later delivery, recovery and reading of that message.
--
-- Wrapped in a transaction: a failure between the CREATE TABLE and the FORCE ROW LEVEL SECURITY below
-- would leave a tenant-scoped table that does not bind its own owner (.claude/rules/prisma.md). There
-- is no CONCURRENTLY here: the table is new and empty.
BEGIN;

-- CreateTable
CREATE TABLE "message_keepers" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    -- The mirror's row id, never the Chatwoot display id: message ids are numbered per account.
    "conversation_id" BIGINT NOT NULL,
    "message_id" INTEGER NOT NULL,
    -- NULL when no agent could keep the message at its election.
    "agent_id" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_keepers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
-- The election: an insert with ON CONFLICT DO NOTHING, then a read of whichever row won.
CREATE UNIQUE INDEX "message_keepers_conversation_id_message_id_key" ON "message_keepers"("conversation_id", "message_id");

-- CreateIndex
CREATE INDEX "message_keepers_tenant_id_idx" ON "message_keepers"("tenant_id");

-- CreateIndex
CREATE INDEX "message_keepers_agent_id_idx" ON "message_keepers"("agent_id");

-- AddForeignKey
ALTER TABLE "message_keepers" ADD CONSTRAINT "message_keepers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_keepers" ADD CONSTRAINT "message_keepers_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
-- A deleted agent takes its elections with it, and the message's next reader elects again.
ALTER TABLE "message_keepers" ADD CONSTRAINT "message_keepers_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS: the policy pair every tenant-scoped table carries (tests/lib/rls-policy-shape.test.ts).
ALTER TABLE "message_keepers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "message_keepers" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "message_keepers"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "message_keepers" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

-- No backfill: a message from before this table has no row, and the first path that needs its keeper
-- elects it then.
COMMIT;
