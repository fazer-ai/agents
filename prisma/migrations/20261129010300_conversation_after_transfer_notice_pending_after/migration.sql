-- The newest message on the conversation when an after-transfer notice was reserved: where the
-- lookup of that send starts. Nullable with no default, so the ALTER only touches the catalog.
ALTER TABLE "conversations" ADD COLUMN "after_transfer_notice_pending_after" INTEGER;
