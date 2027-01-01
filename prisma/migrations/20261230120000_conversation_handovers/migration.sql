-- A CONVERSATION WITH AN AGENT OF ITS OWN (docs/chatwoot.md, "A conversation handed to another agent").
-- Additive: two tables, one nullable column and triggers that write only what those tables say, so a
-- release that does not know them keeps working on this database, and what it does still ends the
-- handovers it should.
--
-- In one transaction, because a trigger without its table, or a table without its forced RLS, is an
-- invariant half applied (.claude/rules/prisma.md).
BEGIN;

CREATE TYPE "HandoverMessageState" AS ENUM ('OWED', 'CLAIMED', 'SETTLED');

CREATE TABLE "conversation_handovers" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "inbox_id" BIGINT,
    "from_agent_id" BIGINT,
    "to_agent_id" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "end_reason" TEXT,

    CONSTRAINT "conversation_handovers_pkey" PRIMARY KEY ("id")
);

-- The messages of a turn that handed the conversation over. One row per message of the conversation,
-- whatever the number of handovers: whoever answers the conversation now owes the ones still OWED.
CREATE TABLE "handover_messages" (
    "conversation_id" BIGINT NOT NULL,
    "message_id" INTEGER NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "handover_id" BIGINT NOT NULL,
    "state" "HandoverMessageState" NOT NULL DEFAULT 'OWED',
    "claimed_at" TIMESTAMP(3),
    "claimed_by" UUID,
    "claimed_reply" UUID,
    "claimed_after_message_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "handover_messages_pkey" PRIMARY KEY ("conversation_id", "message_id")
);

-- The last handover of the conversation, open or ended. Null is a conversation that never had one.
ALTER TABLE "conversations" ADD COLUMN "handover_id" BIGINT;

-- At most one open per conversation.
CREATE UNIQUE INDEX "conversation_handovers_one_open_key" ON "conversation_handovers"("conversation_id") WHERE "ended_at" IS NULL;
-- What the triggers below look for.
CREATE INDEX "conversation_handovers_open_to_agent_idx" ON "conversation_handovers"("to_agent_id") WHERE "ended_at" IS NULL;
CREATE INDEX "conversation_handovers_open_inbox_idx" ON "conversation_handovers"("inbox_id") WHERE "ended_at" IS NULL;

CREATE INDEX "conversation_handovers_conversation_id_idx" ON "conversation_handovers"("conversation_id");
CREATE INDEX "conversation_handovers_inbox_id_idx" ON "conversation_handovers"("inbox_id");
CREATE INDEX "conversation_handovers_from_agent_id_idx" ON "conversation_handovers"("from_agent_id");
CREATE INDEX "conversation_handovers_to_agent_id_idx" ON "conversation_handovers"("to_agent_id");
CREATE INDEX "conversation_handovers_tenant_id_idx" ON "conversation_handovers"("tenant_id");
CREATE INDEX "handover_messages_handover_id_idx" ON "handover_messages"("handover_id");
CREATE INDEX "handover_messages_tenant_id_idx" ON "handover_messages"("tenant_id");

ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "inboxes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_from_agent_id_fkey" FOREIGN KEY ("from_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_to_agent_id_fkey" FOREIGN KEY ("to_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "handover_messages" ADD CONSTRAINT "handover_messages_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handover_messages" ADD CONSTRAINT "handover_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handover_messages" ADD CONSTRAINT "handover_messages_handover_id_fkey" FOREIGN KEY ("handover_id") REFERENCES "conversation_handovers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- NOT VALID: checking the rows here would hold the ACCESS EXCLUSIVE lock of the column for the scan.
-- `20261230120300_validate_conversations_handover_id_fkey` checks them.
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_handover_id_fkey" FOREIGN KEY ("handover_id") REFERENCES "conversation_handovers"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

ALTER TABLE "conversation_handovers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "conversation_handovers" FORCE ROW LEVEL SECURITY;
ALTER TABLE "handover_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "handover_messages" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "conversation_handovers"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
CREATE POLICY tenant_isolation ON "handover_messages"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "conversation_handovers" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "handover_messages" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

-- WHAT ENDS A HANDOVER, written by the database in the statement that makes it true. Many paths write
-- these columns (the mirror, the console, the pass over held conversations, a release that does not know
-- handovers), and one that forgot would leave the conversation with the wrong agent.
--
-- A person, the team or `/reset` also settles what was owed: nobody is to answer it any more. Its claim
-- becomes a dispensal, as for a message somebody chose not to answer, so a person can still ask for the
-- answer. In the other cases it stays owed, by whoever answers the conversation from here on.
--
-- `open` is written before Chatwoot is asked (`claimOpenForHumanQueue`), and goes back to `pending` when it
-- refuses. That write, the one that sets the deadline of the claim, ends nothing: the version Chatwoot gives
-- the change does, or its own event stating `open`. So the status counts only in a write that states it
-- (`conversations_end_handover_a`), since any other event that lands in between rewrites the other columns
-- of a row that says `open` already.
CREATE FUNCTION conversation_handover_follow_conversation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_reason text;
BEGIN
  IF TG_ARGV[0] = 'status' AND NEW.status = 'open' AND OLD.status = 'pending'
     AND NEW.status_claim_from = 'pending'
     AND NEW.status_claim_stamped_at IS NULL
     AND NEW.status_claim_until IS DISTINCT FROM OLD.status_claim_until THEN
    RETURN NULL;
  END IF;
  v_reason := CASE
    WHEN TG_ARGV[0] = 'status' AND NEW.status = 'resolved' THEN 'RESOLVED'
    WHEN (TG_ARGV[0] = 'status' AND NEW.status = 'open')
      OR (NEW.assignee_type IS NOT NULL AND NEW.assignee_type <> 'AgentBot') THEN 'TAKEN_BY_PERSON'
    WHEN NEW.reset_at_message_id IS DISTINCT FROM OLD.reset_at_message_id THEN 'RESET'
    WHEN NEW.inbox_id IS DISTINCT FROM OLD.inbox_id THEN 'INBOX_CHANGED'
  END;
  IF v_reason IS NULL THEN
    RETURN NULL;
  END IF;
  UPDATE conversation_handovers
     SET ended_at = now() AT TIME ZONE 'UTC', end_reason = v_reason
   WHERE id = NEW.handover_id AND ended_at IS NULL;
  IF v_reason <> 'INBOX_CHANGED' THEN
    UPDATE message_reply_claims r SET reason = 'DISPENSED'
      FROM handover_messages m
     WHERE m.conversation_id = NEW.id AND m.state = 'OWED'
       AND r.conversation_id = NEW.id AND r.message_id = m.message_id;
    UPDATE handover_messages SET state = 'SETTLED'
     WHERE conversation_id = NEW.id AND state <> 'SETTLED';
  END IF;
  RETURN NULL;
END $$;

-- Two, fired in the order of their names, so a write of both kinds ends it for what the status says.
CREATE TRIGGER conversations_end_handover_a
  AFTER UPDATE OF status, status_claim_stamped_at ON "conversations"
  FOR EACH ROW WHEN (NEW.handover_id IS NOT NULL)
  EXECUTE FUNCTION conversation_handover_follow_conversation('status');
CREATE TRIGGER conversations_end_handover_b
  AFTER UPDATE OF assignee_type, inbox_id, reset_at_message_id ON "conversations"
  FOR EACH ROW WHEN (NEW.handover_id IS NOT NULL)
  EXECUTE FUNCTION conversation_handover_follow_conversation('rest');

CREATE FUNCTION conversation_handover_follow_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE conversation_handovers
     SET ended_at = now() AT TIME ZONE 'UTC', end_reason = 'INBOX_AGENT_CHANGED'
   WHERE id IN (SELECT id FROM conversation_handovers
                 WHERE inbox_id = NEW.id AND ended_at IS NULL ORDER BY id FOR UPDATE);
  RETURN NULL;
END $$;

CREATE TRIGGER inboxes_end_handovers
  AFTER UPDATE OF agent_id ON "inboxes"
  FOR EACH ROW WHEN (OLD.agent_id IS DISTINCT FROM NEW.agent_id)
  EXECUTE FUNCTION conversation_handover_follow_inbox();

CREATE FUNCTION conversation_handover_follow_agent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE conversation_handovers
     SET ended_at = now() AT TIME ZONE 'UTC', end_reason = 'AGENT_STOPPED'
   WHERE id IN (SELECT id FROM conversation_handovers
                 WHERE to_agent_id = OLD.id AND ended_at IS NULL ORDER BY id FOR UPDATE);
  -- Chatwoot goes on naming the bot of a deleted agent, and it is ours: the application writes it down
  -- before it deletes one, and this covers a row deleted without it.
  IF FOUND AND TG_OP = 'DELETE' THEN
    UPDATE chatwoot_instances i
       SET retired_bot_ids = array_append(i.retired_bot_ids, b.chatwoot_agent_bot_id)
      FROM chatwoot_agent_bots b
     WHERE b.agent_id = OLD.id AND i.id = b.chatwoot_instance_id
       AND NOT b.chatwoot_agent_bot_id = ANY(i.retired_bot_ids);
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE TRIGGER agents_end_handovers
  AFTER UPDATE OF enabled, mode ON "agents"
  FOR EACH ROW WHEN (NOT NEW.enabled OR NEW.mode = 'monitoring')
  EXECUTE FUNCTION conversation_handover_follow_agent();

-- BEFORE, while the rows still name the agent.
CREATE TRIGGER agents_end_handovers_on_delete
  BEFORE DELETE ON "agents"
  FOR EACH ROW EXECUTE FUNCTION conversation_handover_follow_agent();

COMMIT;
