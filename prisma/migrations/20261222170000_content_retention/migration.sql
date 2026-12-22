-- How long the content of an event is kept, in days, on the integration that received it and on the
-- webhook subscription it was sent to (docs/logs.md, "Content retention"). NULL keeps it for good,
-- which is what every row already here did.
ALTER TABLE "integration_instances"
  ADD COLUMN "content_retention_days" INTEGER,
  ADD CONSTRAINT "integration_instances_content_retention_days_check"
    CHECK ("content_retention_days" >= 1);
ALTER TABLE "webhook_subscriptions"
  ADD COLUMN "content_retention_days" INTEGER,
  ADD CONSTRAINT "webhook_subscriptions_content_retention_days_check"
    CHECK ("content_retention_days" >= 1);

-- When the sweep cleared the row's payload. NULL while the row still has it.
ALTER TABLE "inbound_deliveries" ADD COLUMN "content_cleared_at" TIMESTAMP(3);
ALTER TABLE "outbound_webhook_deliveries" ADD COLUMN "content_cleared_at" TIMESTAMP(3);
