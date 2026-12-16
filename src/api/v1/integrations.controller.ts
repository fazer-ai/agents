import { Elysia, t } from "elysia";
import logger from "@/api/lib/logger";
import {
  doc,
  errorResponse,
  headerParameters,
  jsonResponse,
} from "@/api/lib/openapi";
import { trackWork } from "@/lib/shutdown";
import { CATALOG } from "@/modules/integrations/catalog";
import {
  DEFAULT_SIGNATURE_HEADER,
  DEFAULT_STATIC_HEADER,
} from "@/modules/webhooks/inbound/auth";
import {
  processInboundDelivery,
  receiveInbound,
} from "@/modules/webhooks/inbound/service";

// The header Asaas sends its static token in, fixed by the catalog entry the receptor reads.
const ASAAS_AUTH_HEADER = (() => {
  const header = CATALOG.find(
    (entry) => entry.catalogType === "ASAAS",
  )?.inboundAuthHeader;
  if (!header) throw new Error("the Asaas catalog entry names no auth header");
  return header;
})();

// Public, JWT-less inbound receptor for integrations (the n8n-style webhook node). It is NOT
// behind tenancyPlugin/requireAuth: the opaque routeToken resolves the tenant and the
// per-instance auth strategy authenticates the call. Mounted under /api → the path is
// /api/v1/integrations/inbound/:routeToken. POST only, so the GET 404 guards and the SPA
// catch-all never apply.
export const integrationsController = new Elysia({
  prefix: "/v1/integrations",
  tags: ["Integrations"],
}).post(
  "/inbound/:routeToken",
  async ({ params, request }) => {
    // Read the RAW body (HMAC strategies sign the exact bytes; re-serializing the parsed
    // JSON would not match). We never declare/access `body`, so Elysia does not pre-parse it.
    const rawBody = await request.text();
    // Read from the URL, not Elysia's parsed `query`, so a dotted name like `data.id` arrives as the
    // sender wrote it.
    const search = new URL(request.url).searchParams;
    const result = await receiveInbound({
      routeToken: params.routeToken,
      rawBody,
      getHeader: (name) => request.headers.get(name),
      getQuery: (name) => search.get(name),
    });

    // Ack fast (<5s, e.g. Chatwoot auto-escalates pending→open on a slow/non-2xx ack); the
    // dispatch runs detached. processInboundDelivery is idempotent (status CAS) and reclaims a
    // PROCESSING row stranded by a crash once it is stale, so re-firing on a duplicate POST is safe.
    if (
      result.deliveryId !== undefined &&
      result.tenantId !== undefined &&
      !result.deferred &&
      (result.outcome === "queued" || result.outcome === "duplicate")
    ) {
      const { deliveryId, tenantId } = result;
      // NOTE: tracked, so a shutdown waits for the turn the event runs (src/lib/shutdown.ts).
      void trackWork("inbound_delivery", () =>
        processInboundDelivery({ deliveryId, tenantId }),
      ).catch((err) => {
        logger.error(
          "inbound async dispatch failed (delivery %s): %s",
          String(deliveryId),
          err instanceof Error ? err.message : String(err),
        );
      });
    }

    return {
      ack: true,
      outcome: result.outcome,
      ...(result.proactive
        ? {
            delivery_id: result.proactive.deliveryId,
            status: result.proactive.status,
            reason: result.proactive.reason,
          }
        : {}),
    };
  },
  {
    detail: {
      ...doc(
        "Generic inbound webhook",
        "Public receptor for an integration's events, authenticated by the route token and the instance's strategy (an HMAC signature, a static header, or the token alone for an Asaas instance set to `NONE`). It acks within 5 seconds and dispatches asynchronously. An unknown token and a failed authentication answer the same 401, so a probe cannot tell which routes are live.",
      ),
      security: [],
      ...headerParameters([
        {
          name: DEFAULT_SIGNATURE_HEADER,
          required: false,
          description:
            "With HMAC_SHA256: the hex signature of the signed message, optionally prefixed `sha256=`, or, for an instance whose signature format is `parts`, comma-separated `key=value` pairs such as `ts=<timestamp>,v1=<hex>`. An instance can name another header.",
        },
        {
          name: DEFAULT_STATIC_HEADER,
          required: false,
          description:
            "With STATIC_HEADER: the instance's secret token, on an instance that keeps the default header name.",
        },
        {
          name: ASAAS_AUTH_HEADER,
          required: false,
          description:
            "With STATIC_HEADER on an Asaas instance: the token Asaas sends, in place of the default header.",
        },
      ]),
      requestBody: {
        required: true,
        description:
          "The notification as the provider sends it. A direct GENERIC event takes the first shape, while a provider's own payload (Asaas) or the notification a fetch-back instance reads back takes its provider's shape. With HMAC_SHA256 the signature travels in the instance's signature header. What is signed is the raw body, unless the instance names another signed message: a template over the body, the request headers, this URL's query string and the parts of a `key=value` signature header, the shape Mercado Pago and Stripe sign.",
        content: {
          "application/json": {
            schema: {
              anyOf: [
                {
                  type: "object",
                  title: "GENERIC event",
                  required: ["event_id", "conversation_ref", "text"],
                  properties: {
                    event_id: {
                      type: "string",
                      minLength: 1,
                      maxLength: 512,
                      description:
                        "The idempotency key of the event, with no NUL character or unpaired surrogate.",
                    },
                    conversation_ref: {
                      type: "string",
                      minLength: 1,
                      maxLength: 512,
                      description:
                        "The value an HTTP tool of the agent sent as `{{conversation_ref}}`, with no NUL character or unpaired surrogate.",
                    },
                    text: {
                      type: "string",
                      maxLength: 4000,
                      pattern: "\\S",
                      description:
                        "What the agent passes on to the customer of that conversation, line breaks kept, or leaves as a private note when a person holds it. Not blank.",
                    },
                    status: {
                      type: "string",
                      minLength: 1,
                      maxLength: 64,
                      description:
                        "The sender's status for the event, kept with it.",
                    },
                  },
                },
                {
                  type: "object",
                  title: "Proactive message",
                  required: ["event_id", "kind", "message", "to"],
                  properties: {
                    event_id: {
                      type: "string",
                      minLength: 1,
                      maxLength: 512,
                      description:
                        "The idempotency key of the dispatch. The same event_id twice sends once, and it is what a status question names.",
                    },
                    kind: { type: "string", enum: ["proactive_message"] },
                    message: {
                      type: "string",
                      description:
                        "The key of a proactive message registered on an agent of this workspace.",
                    },
                    to: {
                      type: "object",
                      required: ["phone"],
                      properties: {
                        phone: {
                          type: "string",
                          description:
                            "The customer's number with country code, as +5521999990000.",
                        },
                      },
                    },
                    data: {
                      type: "object",
                      additionalProperties: true,
                      description:
                        "The fields the definition maps to the template's variables. A field the template needs and that is missing or blank refuses the event.",
                    },
                  },
                },
                {
                  type: "object",
                  title: "Proactive message status",
                  required: ["event_id", "kind"],
                  properties: {
                    event_id: {
                      type: "string",
                      description: "The event_id the dispatch was fired with.",
                    },
                    kind: {
                      type: "string",
                      enum: ["proactive_message.status"],
                    },
                  },
                },
                {
                  title: "Provider notification",
                  description:
                    "A provider's own payload, read by that integration's mapper, or a notification of any JSON shape that a fetch-back instance uses to read the record back.",
                },
              ],
            },
          },
        },
      },
      responses: {
        200: jsonResponse(
          "Returned once the caller is authenticated; `outcome` says what happened to the delivery.",
          t.Object({
            ack: t.Literal(true),
            outcome: t.Union(
              [
                t.Literal("queued"),
                t.Literal("duplicate"),
                t.Literal("ignored"),
                t.Literal("no-mapper"),
                t.Literal("invalid"),
                t.Literal("uncorrelated"),
                t.Literal("refused"),
                t.Literal("status"),
              ],
              {
                description:
                  "queued = accepted for async dispatch; duplicate = replay of an already-recorded delivery; ignored = deliberately-unhandled lifecycle event; no-mapper = the integration has no inbound mapper registered; invalid = the payload failed the mapper schema (recorded for inspection); uncorrelated = a GENERIC event whose `conversation_ref` does not name a conversation on this integration (unknown, minted by another integration, or its integration deleted): nothing was recorded and nothing will act on it, so stop sending events for that ref; refused = a proactive message refused before anything was sent, `reason` says why; status = the answer to a proactive message status question.",
              },
            ),
            delivery_id: t.Optional(
              t.Nullable(
                t.String({
                  description:
                    "A proactive message's dispatch id. Null on a status question for an event_id never received.",
                }),
              ),
            ),
            status: t.Optional(
              t.String({
                description:
                  "A proactive message's dispatch status: queued, sending, sent, delivered, read, failed, refused, not_sent, or unknown for an event_id never received.",
              }),
            ),
            reason: t.Optional(
              t.Nullable(
                t.String({
                  description:
                    "Why a proactive message was refused, not sent or failed: unknown_key, unsupported_inbox, invalid_phone, invalid_data, missing_field: <fields>, test_mode, proactive_limit, proactive_breaker, or the channel's error.",
                }),
              ),
            ),
          }),
        ),
        400: errorResponse(400),
        401: errorResponse(401),
      },
    },
    params: t.Object({
      routeToken: t.String({
        description:
          "Opaque per-instance route token (not a BigInt id) that resolves the tenant and integration instance and selects its inbound auth strategy.",
      }),
    }),
  },
);
