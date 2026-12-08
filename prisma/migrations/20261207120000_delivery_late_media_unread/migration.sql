-- How a `message_updated` of a customer's voice note arrived (issue #1979): true when it brought the
-- note unread, false when it carried the words, null on every other delivery. Nullable, with no
-- default and no backfill: a row an older build wrote cannot say, and the recovery reads its null as
-- "not known to have arrived unread", the same as false.
ALTER TABLE "chatwoot_webhook_deliveries" ADD COLUMN "late_media_unread" BOOLEAN;
