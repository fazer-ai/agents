import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { renewingFetch } from "@/modules/vault/renewing-fetch";
import { resolveSigningSecret } from "@/modules/vault/service";
import { OUTBOUND_ENVELOPE_VERSION } from "./events";
import { type ExtraHeadersResult, resolveWebhookHeaders } from "./headers";
import { outboundHeaders } from "./signing";

// On-demand "send a sample payload" for a subscription (the Test button). Unlike a real emit, this
// is SYNCHRONOUS: it POSTs a clearly-marked test envelope to the subscription's URL through the SAME
// delivery primitives the worker uses (SSRF guard, HMAC signing with the vault secret, no redirects,
// timeout) and returns the HTTP outcome so the operator gets immediate reachability feedback. It
// never enqueues an OutboundWebhookDelivery and never touches the scheduler. The `event` is the
// sentinel "webhook.test" (NOT a real OUTBOUND_EVENT) so a receiver can tell it apart from live data.

const TEST_TIMEOUT_MS = 10_000;
const TEST_EVENT = "webhook.test";

export interface WebhookTestResult {
  // POST returned a 2xx.
  ok: boolean;
  // HTTP status code, or null when no response was received (SSRF block, DNS/connection error, timeout).
  status: number | null;
  // Short technical reason on failure (shown to the operator), null on success.
  error: string | null;
  // Whether the payload was HMAC-signed (true only when the subscription has a resolvable secretRef).
  signed: boolean;
  // Set when the sample went out UNSIGNED although a secret is configured: the sentence naming which
  // of the two credential problems it is. Null on the two quiet cases (it signed, or no secret is
  // configured), so a subscription that never wanted signing gets no warning.
  warning: string | null;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildTestEnvelope(
  tenantId: bigint,
  events: string[],
): Record<string, unknown> {
  return {
    version: OUTBOUND_ENVELOPE_VERSION,
    instance_id: instanceIdentity.instanceId,
    event: TEST_EVENT,
    occurred_at: new Date().toISOString(),
    tenant_id: String(tenantId),
    data: {
      message:
        "Test delivery from fazer.ai agents. If you received this, your endpoint is reachable.",
      subscribed_events: events,
    },
  };
}

export async function sendWebhookTest(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<WebhookTestResult> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const sub = await runScopedOn(base, ctx, (db) =>
    db.webhookSubscription.findFirst({
      where: { id },
      select: { url: true, secretRef: true, events: true, headers: true },
    }),
  );
  if (!sub)
    throw new NotFoundError(
      "webhook subscription not found",
      "errors.webhookSubscriptionNotFound",
    );

  // A blocked URL is reported as a failed test (with the reason), not a thrown 400 — the operator
  // wants the outcome in the result, same as a connection error.
  try {
    await assertSafeOutboundUrl(sub.url);
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: errMsg(err),
      signed: false,
      warning: null,
    };
  }

  // THE PROBE MIRRORS THE WORKER. A configured-but-unresolvable secret still sends, unsigned,
  // as the worker does, and reports `signed: false` with the sentence naming the credential problem:
  // a probe that takes a different path from the real send misreports the endpoint.
  let secret: string | null = null;
  let warning: string | null = null;
  try {
    const resolved = await runScopedOn(base, ctx, (db) =>
      resolveSigningSecret(db, sub.secretRef),
    );
    secret = resolved.secret;
    warning = resolved.unsignedReason;
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: `secret resolution failed: ${errMsg(err)}`,
      signed: false,
      warning: null,
    };
  }

  // The subscription's own headers, through the worker's resolver: a receiver that refuses a request
  // without them would answer the probe with the same refusal the real delivery gets.
  const extra = await resolveWebhookHeaders(base, tenantId, sub.headers).catch(
    (err): ExtraHeadersResult => ({
      ok: false,
      error: `header credential read failed: ${errMsg(err)}`,
    }),
  );
  if (!extra.ok) {
    return {
      ok: false,
      status: null,
      error: extra.error,
      signed: false,
      warning,
    };
  }

  const rawBody = JSON.stringify(buildTestEnvelope(tenantId, sub.events));
  const ts = Math.floor(Date.now() / 1000);
  const headers = outboundHeaders({
    contentType: "application/json",
    deliveryId: "test",
    timestampSeconds: ts,
    rawBody,
    secret,
    extra: extra.headers,
  });

  try {
    const send = renewingFetch(fetch, extra.renewable ?? [], {
      beforeResend: async (target) => {
        await assertSafeOutboundUrl(target);
        return true;
      },
    });
    const res = await send(sub.url, {
      method: "POST",
      headers,
      body: rawBody,
      redirect: "error",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const ok = res.status >= 200 && res.status < 300;
    return {
      ok,
      status: res.status,
      error: ok ? null : `non-2xx response: ${res.status}`,
      signed: Boolean(secret),
      warning,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: `request failed: ${errMsg(err)}`,
      signed: Boolean(secret),
      warning,
    };
  }
}
