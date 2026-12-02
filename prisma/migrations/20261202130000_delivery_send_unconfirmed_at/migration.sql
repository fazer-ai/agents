-- When a send that may have answered this delivery's message could not be confirmed (issue #1933):
-- Chatwoot refused it and the read that would reconcile it failed, so the customer may already have
-- the answer. Set in the same statement that decides the row, and read in the WHERE of every write
-- that acts on it (the recovery claim, the consumed close and correction, the delivery path's last
-- close, the put-back), so the decision and the status cannot be read apart. The `delivery` line with
-- outcome `unconfirmed` stays as the operator's record; no code reads it to decide state.
--
-- No backfill: no release carried the flow-log decision this replaces, so no row holds one.
ALTER TABLE "chatwoot_webhook_deliveries" ADD COLUMN "send_unconfirmed_at" TIMESTAMP(3);
