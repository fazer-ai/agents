import { Elysia, t } from "elysia";
import {
  doc,
  errorResponse,
  headerParameters,
  jsonResponse,
} from "@/api/lib/openapi";
import basePrisma from "@/api/lib/prisma";
import {
  admissionHolds,
  admitChatwootDelivery,
  queueOverflowHandoff,
} from "@/modules/chatwoot/delivery-queue";
import {
  CHATWOOT_DELIVERY_HEADER,
  CHATWOOT_SIGNATURE_HEADER,
  CHATWOOT_TIMESTAMP_HEADER,
} from "@/modules/chatwoot/signing";
import {
  handToRecovery,
  processRecordedChatwootDelivery,
  receiveChatwootWebhook,
} from "@/modules/chatwoot/webhook";

// Public, JWT-less Chatwoot Agent Bot webhook receiver. Not behind tenancyPlugin/requireAuth:
// the opaque routeToken resolves the tenant and the per-instance HMAC secret authenticates the
// call. Mounted under /api → the effective path is /api/v1/chatwoot/webhook/:routeToken, which
// MUST equal CHATWOOT_WEBHOOK_MOUNT (asserted in tests). POST only, so the GET 404 guards and
// the SPA catch-all never apply.
export const chatwootController = new Elysia({
  prefix: "/v1/chatwoot",
  tags: ["Channels"],
}).post(
  "/webhook/:routeToken",
  async ({ params, request }) => {
    // Read the RAW body: the HMAC signs the exact bytes Chatwoot sent; re-serializing the
    // parsed JSON would not match. We never declare/access `body`, so Elysia does not pre-parse.
    const rawBody = await request.text();
    const result = await receiveChatwootWebhook({
      routeToken: params.routeToken,
      rawBody,
      getHeader: (name) => request.headers.get(name),
    });

    // NOTE: The ledger row is committed by the time `receiveChatwootWebhook` returns, so this 200 is
    // backed: a death from here on leaves a PENDING row the next drain hands to the delivery recovery
    // (a customer message) or processes from its stored body (anything else). Processing waits behind
    // the admission bound rather than competing for the pool; a customer message the waiting bound turns
    // away goes to the recovery now. A redelivery of a row still PENDING is dispatched too and the CAS
    // decides; one of a settled row is not (docs/chatwoot.md, "Webhook receiver").
    if (
      result.outcome === "queued" &&
      result.dispatch === true &&
      result.tenantId !== undefined &&
      result.instanceId !== undefined &&
      result.deliveryRowId !== undefined &&
      result.normalized !== undefined
    ) {
      const {
        tenantId,
        instanceId,
        deliveryRowId,
        agentBotId = null,
        receiptBindingGeneration = null,
        normalized,
        receivedAt = Date.now(),
      } = result;
      const lane = result.turnBearing === true ? "turn" : "meta";
      // Held already (a redelivery of a row waiting here) is a duplicate, not a full lane.
      const duplicate = admissionHolds(deliveryRowId);
      const admitted = admitChatwootDelivery(
        deliveryRowId,
        () =>
          processRecordedChatwootDelivery({
            tenantId,
            instanceId,
            deliveryRowId,
            agentBotId,
            normalized,
            receiptBindingGeneration,
          }),
        lane,
        receivedAt,
      );
      // Not admitted and not a duplicate: the waiting bound turned it away.
      // A control command in the turn lane stays PENDING with its body for the drain instead.
      if (!admitted && !duplicate && result.recoverable === true) {
        // One handoff at a time, behind the others. Failures are logged inside, and a handoff refused
        // or failed leaves the row PENDING, which the next drain hands over.
        queueOverflowHandoff(() =>
          handToRecovery(basePrisma, {
            tenantId,
            instanceId,
            rowId: deliveryRowId,
            from: "PENDING",
            event: normalized.event,
            conversationId: normalized.conversationId,
            messageId: normalized.message?.id ?? null,
            reason: "waiting_bound",
          }),
        );
      }
    }

    return { ack: true, outcome: result.outcome };
  },
  {
    detail: {
      ...doc(
        "Chatwoot bot webhook",
        "Public Agent Bot webhook receiver, authenticated by the route token and the HMAC signature header, never by a session or a bearer. It records the delivery, acks within 5 seconds and processes it asynchronously.",
      ),
      security: [],
      ...headerParameters([
        {
          name: CHATWOOT_SIGNATURE_HEADER,
          required: true,
          description:
            "`sha256=` and the hex HMAC-SHA256, keyed by the Agent Bot's secret, of the timestamp header, a dot and the raw body.",
        },
        {
          name: CHATWOOT_TIMESTAMP_HEADER,
          required: true,
          description:
            "Unix time in seconds when the event was signed. One more than 300 seconds away from the server's clock is refused.",
        },
        {
          name: CHATWOOT_DELIVERY_HEADER,
          required: false,
          description:
            "The delivery id, the idempotency key of the event. Without it, a digest of the body is the key.",
        },
      ]),
      requestBody: {
        required: true,
        description:
          "The Agent Bot event exactly as Chatwoot sends it. The signature covers these bytes, so a client signs the body it sends and never a re-serialization.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["event"],
              properties: {
                event: {
                  type: "string",
                  description:
                    "The event name, such as `message_created`, `message_updated` or `conversation_status_changed`. The rest of the body is the subject of that event.",
                },
              },
            },
          },
        },
      },
      responses: {
        200: jsonResponse(
          "Returned once the caller is authenticated and the delivery is recorded; `outcome` says what happened to the event.",
          t.Object({
            ack: t.Literal(true),
            outcome: t.Union(
              [
                t.Literal("queued"),
                t.Literal("duplicate"),
                t.Literal("ignored"),
                t.Literal("processed"),
              ],
              {
                description:
                  "queued = accepted for async handling; duplicate = replay of an already-recorded event; ignored = an event shape the receiver does not handle, or a message update that repeats the last processed payload of the same message (a delivery receipt), acked with nothing recorded, or a channel connection change that is not newer than the one stored or names an inbox not mirrored here; processed = a channel connection change applied before the ack.",
              },
            ),
          }),
        ),
        400: errorResponse(400),
        401: errorResponse(
          401,
          "The token is unknown or the signature is bad, which answer alike so a probe cannot tell which routes are live.",
        ),
        503: errorResponse(
          503,
          "The delivery could not be recorded, so the sender should retry.",
        ),
      },
    },
    params: t.Object({
      routeToken: t.String({
        description:
          "Opaque per-instance route token (not a BigInt id) that resolves the tenant and instance and binds the HMAC secret.",
      }),
    }),
  },
);
