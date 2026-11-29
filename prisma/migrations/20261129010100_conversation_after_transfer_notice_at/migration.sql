-- When the after-transfer notice last went out on a conversation (issue #1893). Nullable with no
-- default, so the ALTER only touches the catalog.
ALTER TABLE "conversations" ADD COLUMN "after_transfer_notice_at" TIMESTAMP(3);
