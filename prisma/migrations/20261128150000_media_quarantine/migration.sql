-- Contacts whose media no longer goes to any vision provider, after a read raised a child-safety
-- signal (docs/media-quarantine.md). One row per episode; `released_at` null is the one in force.
-- One transaction: a failure after CREATE TABLE must not leave the table without its tenant policy.
BEGIN;

CREATE TABLE "media_quarantines" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "chatwoot_instance_id" BIGINT NOT NULL,
    "contact_id" BIGINT,
    "chatwoot_contact_id" INTEGER,
    "conversation_id" BIGINT,
    "chatwoot_conversation_id" INTEGER NOT NULL,
    "chatwoot_inbox_id" INTEGER,
    "message_id" INTEGER NOT NULL,
    "attachment_id" INTEGER,
    "signal" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_at" TIMESTAMP(3),
    "released_by" TEXT,
    "reading_agent_id" BIGINT,
    "open_attempted_at" TIMESTAMP(3),
    "opened_at" TIMESTAMP(3),
    "handed_off_at" TIMESTAMP(3),
    "note_attempted_at" TIMESTAMP(3),
    "note_lookup_after" INTEGER,
    "noted_at" TIMESTAMP(3),
    "alerted_at" TIMESTAMP(3),

    CONSTRAINT "media_quarantines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "media_quarantines_tenant_id_chatwoot_instance_id_chatwoot_c_idx" ON "media_quarantines"("tenant_id", "chatwoot_instance_id", "chatwoot_conversation_id");
CREATE INDEX "media_quarantines_tenant_id_created_at_idx" ON "media_quarantines"("tenant_id", "created_at");

-- At most one quarantine in force per contact, so a burst of signals on the same contact is one
-- row and one alert. Partial, which Prisma cannot declare: the service catches the conflict.
CREATE UNIQUE INDEX "media_quarantines_active_contact_key" ON "media_quarantines"("tenant_id", "contact_id") WHERE "released_at" IS NULL AND "contact_id" IS NOT NULL;

-- The episodes in force on an instance, whatever their contact: the check before every vision read
-- and transcription looks them up by sender and by conversation, and released history stays out of
-- the scan. Partial, which Prisma cannot declare either.
CREATE INDEX "media_quarantines_active_instance_idx" ON "media_quarantines"("tenant_id", "chatwoot_instance_id") WHERE "released_at" IS NULL;

ALTER TABLE "media_quarantines" ADD CONSTRAINT "media_quarantines_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "media_quarantines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_quarantines" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "media_quarantines"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
DO $$ BEGIN EXECUTE format(
  'CREATE POLICY fleet_super_admin ON "media_quarantines" TO %I USING (true) WITH CHECK (true)',
  public.fazerai_fleet_role()); END $$;

COMMIT;
