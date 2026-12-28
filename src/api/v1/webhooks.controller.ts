import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import {
  parseQueryCount,
  parseQueryId,
  parseQueryInstant,
} from "@/api/lib/query-filters";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { CONTENT_RETENTION_DAYS_RANGE } from "@/lib/content-retention";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  getWebhookDelivery,
  type ListDeliveriesOpts,
  listWebhookDeliveries,
  OUTBOUND_DELIVERY_STATUSES,
  requeueWebhookDelivery,
} from "@/modules/webhooks/outbound/deliveries";
import {
  OUTBOUND_EVENTS,
  outboundEventGroups,
} from "@/modules/webhooks/outbound/events";
import {
  WEBHOOK_ATTEMPTS_DEFAULT,
  WEBHOOK_ATTEMPTS_RANGE,
  WEBHOOK_RETRY_WINDOW_MINUTES_DEFAULT,
  WEBHOOK_RETRY_WINDOW_MINUTES_RANGE,
} from "@/modules/webhooks/outbound/limits";
import {
  createWebhookSubscription,
  deleteWebhookSubscription,
  listWebhookSubscriptions,
  resumeWebhookSubscription,
  updateWebhookSubscription,
  type WebhookSubscriptionCreate,
  type WebhookSubscriptionUpdate,
} from "@/modules/webhooks/outbound/subscriptions";
import { sendWebhookTest } from "@/modules/webhooks/outbound/test";

// Outbound webhook subscriptions (fan-out targets). TENANT_ADMIN. The secret VALUE never crosses this
// surface: `secretRef` is a NAME into the tenant vault. The service's translationKeys are declared
// here because the API i18n extractor's glob does not reach src/modules.
// translate('errors.unknownWebhookEvent', 'Unknown webhook event: {{event}}')
// translate('errors.webhookSubscriptionNotFound', 'Webhook subscription not found')
// translate('errors.webhookDeleteUnfinished', 'This webhook no longer receives events, but it still has deliveries to delete. Delete it again to continue.')
// translate('errors.webhookDeliveryNotFound', 'Webhook delivery not found')
// translate('errors.webhookDeliveryNotDead', 'Only a dead delivery can be requeued; this one is {{status}}')
// translate('errors.webhookDeliveryContentCleared', 'The retention period of this subscription already cleared the content of this delivery, so it can no longer be sent again.')
// translate('errors.unknownDeliveryStatus', 'Unknown delivery status: {{status}}')
// translate('errors.webhookHeadersInvalid', 'Invalid headers: {{reason}}.')
// translate('errors.webhookHeadersTooMany', 'at most {{max}} headers')
// translate('errors.webhookHeaderBadName', '"{{name}}" is not a valid header name')
// translate('errors.webhookHeaderDuplicate', 'header "{{name}}" is declared twice')
// translate('errors.webhookHeaderReserved', 'header "{{name}}" is set by the delivery itself')
// translate('errors.webhookHeaderValueOrSecret', 'header "{{name}}" needs exactly one of a value or a vault secret')
// translate('errors.webhookHeaderTooLong', 'header "{{name}}" is longer than {{max}} characters')
// translate('errors.webhookHeaderUnsafeCharacter', 'header "{{name}}" has a character a header cannot carry (printable ASCII only)')

// One extra request header, in both writes. `value` and `secretRef` are exclusive: a literal value
// is shown back on reads, a vault reference is read at send time and its value never is.
const headersBody = t.Array(
  t.Object(
    {
      name: t.String({
        description:
          "Header name (an HTTP token). `content-type`, `content-length`, `host`, `connection`, `transfer-encoding` and any `x-fazerai-*` or `x-secretaria-*` name are refused: the delivery sets them.",
      }),
      value: t.Optional(
        t.Nullable(
          t.String({
            description:
              "Literal value, printable ASCII. Returned on reads; use `secretRef` for anything secret.",
          }),
        ),
      ),
      secretRef: t.Optional(
        t.Nullable(
          t.String({
            description:
              "Vault reference (`vault:<id>`) whose value is sent as this header. A bearer-token credential is sent as `Bearer <token>`. The value is never returned.",
          }),
        ),
      ),
    },
    { additionalProperties: false },
  ),
  {
    description:
      "Extra request headers sent on every delivery, its retries, a requeue and the test send. Each has `value` or `secretRef`, exactly one. On update the list replaces the stored one; [] clears it.",
  },
);

// How deliveries are retried and kept, in both writes.
const deliverySettingsBody = {
  maxAttempts: t.Optional(
    t.Integer({
      minimum: WEBHOOK_ATTEMPTS_RANGE.min,
      maximum: WEBHOOK_ATTEMPTS_RANGE.max,
      description: `How many attempts a delivery gets, the first included (${WEBHOOK_ATTEMPTS_RANGE.min} to ${WEBHOOK_ATTEMPTS_RANGE.max}, ${WEBHOOK_ATTEMPTS_DEFAULT} when never set). Only a timeout, a broken connection, 408, 429 and 5xx are retried.`,
    }),
  ),
  retryWindowMinutes: t.Optional(
    t.Integer({
      minimum: WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.min,
      maximum: WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.max,
      description: `For how many minutes since its first attempt a delivery may be retried (${WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.min} to ${WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.max}, ${WEBHOOK_RETRY_WINDOW_MINUTES_DEFAULT} when never set). A \`Retry-After\` past it ends the delivery.`,
    }),
  ),
  contentRetentionDays: t.Optional(
    t.Union(
      [
        t.Integer({
          minimum: CONTENT_RETENTION_DAYS_RANGE.min,
          maximum: CONTENT_RETENTION_DAYS_RANGE.max,
        }),
        t.Null(),
      ],
      {
        description: `For how many days the payload of a finished delivery is kept (${CONTENT_RETENTION_DAYS_RANGE.min} to ${CONTENT_RETENTION_DAYS_RANGE.max}). Past it the payload is cleared, which cannot be undone, and the delivery can no longer be requeued. Null, the default, keeps it as long as the delivery. A period longer than the instance's log retention keeps the finished deliveries themselves that long too.`,
      },
    ),
  ),
};

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// Exported for the drift guard: the refusal matrix is what this route promises, and a test that
// can only reach it through auth + tenancy would be testing three things to assert one.
export function parseDeliveryQuery(query: {
  status?: string;
  subscriptionId?: string;
  event?: string;
  since?: string;
  until?: string;
  limit?: string;
  cursor?: string;
}): ListDeliveriesOpts {
  return {
    status: query.status,
    subscriptionId: parseQueryId(query.subscriptionId, "subscriptionId"),
    event: query.event,
    since: parseQueryInstant(query.since, "since"),
    until: parseQueryInstant(query.until, "until"),
    limit: parseQueryCount(query.limit, "limit"),
    cursor: parseQueryId(query.cursor, "cursor"),
  };
}

export const webhooksController = new Elysia({
  prefix: "/v1/webhooks",
  tags: ["Webhooks"],
})
  .use(tenancyPlugin)
  .get(
    "/events",
    () => ({
      instance: instanceIdentity,
      events: OUTBOUND_EVENTS,
      families: outboundEventGroups(),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List outbound events",
        "Returns the closed set of outbound webhook event names, flat in `events` and grouped by family in `families`; a subscription can hold an event name or a family wildcard (`document.*`), which also receives events added to that family later.",
      ),
      response: errors(401, 403),
    },
  )
  .get(
    "/subscriptions",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      subscriptions: await listWebhookSubscriptions(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List webhook subscriptions",
        "Returns the tenant's outbound webhook subscriptions; the secret value never crosses this surface.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .post(
    "/subscriptions",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      subscription: await createWebhookSubscription(
        ctxOrThrow(tenantContext),
        body as WebhookSubscriptionCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create webhook subscription",
        "Creates an outbound webhook subscription; events (names or family wildcards like `document.*`) are validated against the closed OUTBOUND_EVENTS set and its families, and the secret value never crosses this surface.",
      ),
      body: t.Object({
        url: t.String({
          minLength: 1,
          maxLength: 2048,
          description:
            "Delivery url for the outbound webhook (1 to 2048 characters).",
        }),
        events: t.Array(t.String(), {
          minItems: 1,
          description:
            "Event names or family wildcards (`document.*`) to subscribe to, from GET /events; an unknown name or family is rejected with 400.",
        }),
        secretRef: t.Optional(
          t.Nullable(
            t.String({
              minLength: 1,
              maxLength: 128,
              description:
                "Vault reference (`vault:<id>`, from GET /v1/vault) for the signing secret. Never the secret itself, and never an entry name; null for none.",
            }),
          ),
        ),
        headers: t.Optional(headersBody),
        enabled: t.Optional(
          t.Boolean({
            description: "Whether the subscription receives deliveries.",
          }),
        ),
        ...deliverySettingsBody,
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .patch(
    "/subscriptions/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      subscription: await updateWebhookSubscription(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as WebhookSubscriptionUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update webhook subscription",
        "Updates fields of an outbound webhook subscription by id; events (names or family wildcards like `document.*`) are validated against the closed OUTBOUND_EVENTS set and its families.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Webhook subscription id (BigInt serialized as a string).",
        }),
      }),
      body: t.Object({
        url: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 2048,
            description: "New delivery url (1 to 2048 characters).",
          }),
        ),
        events: t.Optional(
          t.Array(t.String(), {
            minItems: 1,
            description:
              "New event names or family wildcards (`document.*`) to subscribe to, from GET /events; an unknown name or family is rejected with 400.",
          }),
        ),
        secretRef: t.Optional(
          t.Nullable(
            t.String({
              minLength: 1,
              maxLength: 128,
              description:
                "New vault reference (`vault:<id>`) for the signing secret, or null to clear it.",
            }),
          ),
        ),
        headers: t.Optional(headersBody),
        enabled: t.Optional(
          t.Boolean({
            description: "Whether the subscription receives deliveries.",
          }),
        ),
        ...deliverySettingsBody,
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .delete(
    "/subscriptions/:id",
    async ({ tenantContext, params }) => {
      await deleteWebhookSubscription(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete webhook subscription",
        "Removes an outbound webhook subscription by id, with its deliveries. The subscription is disabled first. One with more deliveries than a request has time to delete answers 409 `errors.webhookDeleteUnfinished`: it stays disabled, and the same call continues from there.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Webhook subscription id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404, 409),
    },
  )
  // Synchronously POSTs a sample `webhook.test` payload to the subscription's URL (signed if it has a
  // secretRef) and returns the delivery outcome: a reachability probe, not a queued event.
  .post(
    "/subscriptions/:id/test",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      result: await sendWebhookTest(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Test webhook subscription",
        "Synchronously posts a sample webhook.test payload to the subscription url, signed if it has a secretRef, and returns the delivery outcome.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Webhook subscription id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/subscriptions/:id/resume",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      subscription: await resumeWebhookSubscription(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Resume webhook subscription",
        "Ends the pause a subscription enters after its receiver refuses the credential (401 or 403) several times in a row; the deliveries waiting go out on the next worker tick. Does nothing to one that is not paused.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Webhook subscription id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // ── deliveries ──
  // The delivery ledger, read-only plus one requeue, so an integrator never reads
  // `outbound_webhook_deliveries` (whose columns the worker owns) directly. Keyset pagination by id desc, same shape as /v1/logs. The payload is never returned.
  .get(
    "/deliveries",
    async ({ tenantContext, query }) => ({
      instance: instanceIdentity,
      ...(await listWebhookDeliveries(
        ctxOrThrow(tenantContext),
        parseDeliveryQuery(query),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      query: t.Object({
        status: t.Optional(
          t.String({
            description: `Filter by delivery status: ${OUTBOUND_DELIVERY_STATUSES.join(", ")}. An unknown value is rejected with 400.`,
          }),
        ),
        subscriptionId: t.Optional(
          t.String({
            description:
              "Filter by webhook subscription id (BigInt serialized as a string).",
          }),
        ),
        event: t.Optional(
          t.String({ description: "Filter by event name (from GET /events)." }),
        ),
        since: t.Optional(
          t.String({
            description:
              "Lower bound on enqueue time, as an ISO 8601 instant with an offset (2026-01-01T00:00:00Z). A date alone is rejected with 400.",
          }),
        ),
        until: t.Optional(
          t.String({
            description:
              "Upper bound on enqueue time, as an ISO 8601 instant with an offset (2026-01-01T00:00:00Z). A date alone is rejected with 400.",
          }),
        ),
        limit: t.Optional(
          t.String({
            description:
              "Max rows to return (positive integer string, default 50, capped at 200).",
          }),
        ),
        cursor: t.Optional(
          t.String({
            description:
              "Keyset cursor (id of the last row from the previous page).",
          }),
        ),
      }),
      detail: doc(
        "List webhook deliveries",
        "Lists this tenant's outbound webhook deliveries newest first, with keyset pagination. Returns delivery state (status, attempts, last error, the event and subscription it belongs to) and never the payload.",
      ),
      response: errors(400, 401, 403, 404),
    },
  )
  .get(
    "/deliveries/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      delivery: await getWebhookDelivery(
        ctxOrThrow(tenantContext),
        requireDbId(params.id, "deliveryId"),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Webhook delivery id (BigInt serialized as a string).",
        }),
      }),
      detail: doc(
        "Get webhook delivery",
        "Returns one outbound webhook delivery by id; the payload is never included.",
      ),
      response: errors(400, 401, 403, 404),
    },
  )
  // Puts a DEAD delivery back in the worker's queue: status PENDING, `attempts` reset to 0 so the
  // retry ladder starts over, next attempt due immediately. Only DEAD can be requeued: a delivery
  // the worker is currently posting (SENDING) would be at risk of a double delivery, and anything
  // else is either already queued or already delivered. The refusal names the current status (409).
  .post(
    "/deliveries/:id/requeue",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      delivery: await requeueWebhookDelivery(
        ctxOrThrow(tenantContext),
        requireDbId(params.id, "deliveryId"),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Webhook delivery id (BigInt serialized as a string).",
        }),
      }),
      detail: doc(
        "Requeue webhook delivery",
        "Returns a dead delivery to the worker queue with its attempt count reset. Only a delivery in DEAD is accepted; any other status is refused with 409 naming it.",
      ),
      response: errors(400, 401, 403, 404, 409),
    },
  );
