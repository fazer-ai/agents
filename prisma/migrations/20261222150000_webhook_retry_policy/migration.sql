-- How an outbound webhook subscription retries, and the pause after its credential is refused
-- (docs/api-and-fleet.md, "Retries"). The defaults are what the worker did before: 8 attempts, whose
-- backoff adds up to a few minutes, well inside the hour. `auth_epoch` moves each time the
-- subscription resumes, so a refusal of a request sent before that does not count.
ALTER TABLE "webhook_subscriptions"
  ADD COLUMN "max_attempts" INTEGER NOT NULL DEFAULT 8,
  ADD COLUMN "retry_window_minutes" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "auth_refusals" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "auth_epoch" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "paused_until" TIMESTAMP(3);

-- When the first request of the current run went out: what the retry window counts from. NULL until
-- then, and again after a requeue.
ALTER TABLE "outbound_webhook_deliveries" ADD COLUMN "first_attempt_at" TIMESTAMP(3);
