-- The reservation of an after-transfer notice whose send has not been confirmed yet. Nullable with
-- no default, so the ALTER only touches the catalog.
ALTER TABLE "conversations" ADD COLUMN "after_transfer_notice_pending_at" TIMESTAMP(3);
