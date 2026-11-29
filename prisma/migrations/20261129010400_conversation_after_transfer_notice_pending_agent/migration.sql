-- The agent whose run reserved an after-transfer notice: a reservation left unsettled across an
-- inbox rebind is recovered without the new agent's label or line. Nullable with no default, so the
-- ALTER only touches the catalog.
ALTER TABLE "conversations" ADD COLUMN "after_transfer_notice_pending_agent_id" BIGINT;
