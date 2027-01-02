-- A HANDOVER A PERSON ASKED FOR (docs/chatwoot.md, "A conversation handed to another agent"). Additive: one
-- table, three nullable columns and triggers that do nothing without a row in that table, so a release that
-- does not know it keeps working on this database.
--
-- In one transaction, because a trigger without its table, or a table without its forced RLS, is an
-- invariant half applied (.claude/rules/prisma.md).
BEGIN;

-- Who asked: 'PERSON' or 'AGENT', the account of the person and what they asked through. Null on the handovers
-- from before.
ALTER TABLE "conversation_handovers" ADD COLUMN "origin" TEXT;
ALTER TABLE "conversation_handovers" ADD COLUMN "requested_by_user_id" BIGINT;
ALTER TABLE "conversation_handovers" ADD COLUMN "requested_via" TEXT;
ALTER TABLE "conversation_handovers" ADD CONSTRAINT "conversation_handovers_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "conversation_handovers_requested_by_user_id_idx" ON "conversation_handovers"("requested_by_user_id");

-- One being made, of a conversation that is with the team: it has to go back to `pending` in Chatwoot before
-- the agent can have it. It is not a handover yet, and its row is deleted when it becomes one or is given up.
CREATE TABLE "handover_requests" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" BIGINT NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    -- Null once the agent is deleted: the conversation may be on its way back all the same.
    "to_agent_id" BIGINT,
    "to_agent_name" TEXT NOT NULL,
    "requested_by_user_id" BIGINT,
    "requested_via" TEXT NOT NULL DEFAULT 'user',
    -- The conversation's last handover as it was asked: one after it is not for this request to change.
    "last_handover_id" BIGINT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    -- The handover the trigger below made of it.
    "handover_id" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "handover_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "handover_requests_conversation_id_key" ON "handover_requests"("conversation_id");
CREATE INDEX "handover_requests_tenant_id_idx" ON "handover_requests"("tenant_id");
CREATE INDEX "handover_requests_to_agent_id_idx" ON "handover_requests"("to_agent_id");
CREATE INDEX "handover_requests_requested_by_user_id_idx" ON "handover_requests"("requested_by_user_id");
CREATE INDEX "handover_requests_handover_id_idx" ON "handover_requests"("handover_id");

ALTER TABLE "handover_requests" ADD CONSTRAINT "handover_requests_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handover_requests" ADD CONSTRAINT "handover_requests_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handover_requests" ADD CONSTRAINT "handover_requests_to_agent_id_fkey" FOREIGN KEY ("to_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "handover_requests" ADD CONSTRAINT "handover_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "handover_requests" ADD CONSTRAINT "handover_requests_handover_id_fkey" FOREIGN KEY ("handover_id") REFERENCES "conversation_handovers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "handover_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "handover_requests" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "handover_requests"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

DO $$
DECLARE
  v_fleet name := public.fazerai_fleet_role();
BEGIN
  EXECUTE format(
    'CREATE POLICY fleet_super_admin ON "handover_requests" TO %I USING (true) WITH CHECK (true)',
    v_fleet);
END $$;

-- The write that brings the conversation back to the agents makes the chosen one answer it, whoever writes it
-- (the console, or the webhook of that same change, which can arrive first), so the inbox's agent never has
-- it in between. Only that: what the customer is owed is the application's to say
-- (src/modules/conversations/handover-request.ts).
--
-- The agent is locked as in `handOverConversation`, so one being switched off is seen off here, or finds
-- this handover to end.
CREATE FUNCTION conversation_start_requested_handover() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_request handover_requests%ROWTYPE;
  v_inbox_agent bigint;
  v_back boolean;
BEGIN
  SELECT * INTO v_request FROM handover_requests
   WHERE conversation_id = NEW.id AND expires_at > now() AT TIME ZONE 'UTC';
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- Handed over again since, by somebody else.
  IF NEW.handover_id > GREATEST(v_request.handover_id, v_request.last_handover_id, 0) THEN
    RETURN NEW;
  END IF;
  -- Made already, or it is with an agent of its own.
  PERFORM 1 FROM conversation_handovers
   WHERE id = NEW.handover_id
     AND (ended_at IS NULL OR (id = v_request.handover_id AND end_reason = 'RETURNED'));
  IF FOUND THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM agents
   WHERE id = v_request.to_agent_id AND enabled AND mode <> 'monitoring' FOR SHARE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  SELECT agent_id INTO v_inbox_agent FROM inboxes WHERE id = NEW.inbox_id FOR SHARE;
  IF v_inbox_agent IS NULL THEN
    RETURN NEW;
  END IF;
  -- Back with the inbox's own agent, it is a handover that is over, as when another agent gives it back.
  v_back := v_inbox_agent = v_request.to_agent_id;
  INSERT INTO conversation_handovers
         (tenant_id, conversation_id, inbox_id, to_agent_id, origin, requested_by_user_id, requested_via,
          ended_at, end_reason)
  VALUES (NEW.tenant_id, NEW.id, NEW.inbox_id, v_request.to_agent_id, 'PERSON', v_request.requested_by_user_id,
          v_request.requested_via,
          CASE WHEN v_back THEN now() AT TIME ZONE 'UTC' END, CASE WHEN v_back THEN 'RETURNED' END)
  RETURNING id INTO NEW.handover_id;
  UPDATE handover_requests SET handover_id = NEW.handover_id WHERE id = v_request.id;
  RETURN NEW;
END $$;

CREATE TRIGGER conversations_start_requested_handover
  BEFORE UPDATE OF status, assignee_type ON "conversations"
  FOR EACH ROW WHEN (NEW.status = 'pending' AND (NEW.assignee_type IS NULL OR NEW.assignee_type = 'AgentBot'))
  EXECUTE FUNCTION conversation_start_requested_handover();

COMMIT;
