-- Extra request headers on an outbound webhook subscription (issue #2062): an access gateway in front
-- of the receiver asks for its own client id and secret, and the receiver for a bearer token. A
-- secret header holds a `vault:<id>` reference, never the value.
ALTER TABLE "webhook_subscriptions" ADD COLUMN "headers" JSONB NOT NULL DEFAULT '[]';
