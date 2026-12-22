import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { webhookCreate, webhookUpdate } from "@/modules/mcp/write-webhooks";
import { webhookHeadersProblem } from "@/modules/webhooks/outbound/headers";
import {
  createWebhookSubscription,
  listWebhookSubscriptions,
  updateWebhookSubscription,
} from "@/modules/webhooks/outbound/subscriptions";
import { sendWebhookTest } from "@/modules/webhooks/outbound/test";
import { processOutboundBatch } from "@/modules/webhooks/outbound/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { outboundUrl } from "../utils/outbound";

// Extra request headers on an outbound subscription: a receiver behind an access gateway
// refuses a delivery without the gateway's client id and secret and its own bearer token. What each
// test guards: the headers reach EVERY send (worker attempt, test send), a secret one is read from
// the vault at send time and its value appears in no read, preview, audit row or delivery record,
// and a name the delivery sets itself can never be declared.

describe("webhookHeadersProblem", () => {
  test.each([
    "content-type",
    "Content-Length",
    "HoSt",
    "X-FazerAI-Delivery",
    "x-fazerai-anything",
    "X-Secretaria-Signature",
    "transfer-encoding",
  ])("refuses the delivery's own header %s", (name) => {
    expect(webhookHeadersProblem([{ name, value: "1" }])?.key).toBe(
      "errors.webhookHeaderReserved",
    );
  });

  test("refuses a name that is not an HTTP token and a value with a line break", () => {
    expect(webhookHeadersProblem([{ name: "a b", value: "1" }])?.key).toBe(
      "errors.webhookHeaderBadName",
    );
    expect(
      webhookHeadersProblem([{ name: "X-Probe", value: "a\r\nX-Evil: 1" }])
        ?.key,
    ).toBe("errors.webhookHeaderUnsafeCharacter");
  });

  test("refuses the same name twice in any casing, and an entry with both or neither source", () => {
    expect(
      webhookHeadersProblem([
        { name: "X-Probe", value: "1" },
        { name: "x-probe", value: "2" },
      ])?.key,
    ).toBe("errors.webhookHeaderDuplicate");
    expect(
      webhookHeadersProblem([
        { name: "X-Probe", value: "1", secretRef: "vault:1" },
      ])?.key,
    ).toBe("errors.webhookHeaderValueOrSecret");
    expect(webhookHeadersProblem([{ name: "X-Probe" }])?.key).toBe(
      "errors.webhookHeaderValueOrSecret",
    );
  });

  test("accepts a literal header and a secret one side by side", () => {
    expect(
      webhookHeadersProblem([
        { name: "CF-Access-Client-Id", value: "client-1" },
        { name: "CF-Access-Client-Secret", secretRef: "vault:1" },
      ]),
    ).toBeNull();
  });
});

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

// Markers no name, url or fixture text contains, so finding one anywhere is a leak.
const GATEWAY_SECRET = "MARKER_GATEWAY_A";
const BEARER_TOKEN = "MARKER_BEARER_B";
const ROTATED_SECRET = "MARKER_ROTATED_C";
const passthroughSafe = async (u: string) => new URL(u);

let tenantId = 0n;
let gatewayRef = "";
let bearerRef = "";
let rotatedRef = "";
let missingRef = "";

const ctx = (): TenantContext => ({
  tenantId,
  userId: 4401n,
  role: "TENANT_ADMIN",
});

const principal = (): VerifiedToken => ({
  userId: 4401n,
  tenantId,
  role: "TENANT_ADMIN",
  scopes: ["mcp:read", "mcp:write"],
  clientId: "c",
  jti: "j",
});

function textOf(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
}

function expectNoSecret(v: unknown): void {
  const text = textOf(v);
  for (const marker of [GATEWAY_SECRET, BEARER_TOKEN, ROTATED_SECRET]) {
    expect(text).not.toContain(marker);
  }
}

const gatewayHeaders = () => [
  { name: "CF-Access-Client-Id", value: "client-2062" },
  { name: "CF-Access-Client-Secret", secretRef: gatewayRef },
  { name: "Authorization", secretRef: bearerRef },
];

function captureFetch(status = 204) {
  const calls: Record<string, string>[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    // Lowercased here: the send passes a plain object, and a receiver compares names caselessly.
    calls.push(
      Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(
          ([k, v]) => [k.toLowerCase(), v],
        ),
      ),
    );
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function seedDelivery(subscriptionId: bigint): Promise<bigint> {
  const row = await suDb.outboundWebhookDelivery.create({
    data: {
      tenantId,
      subscriptionId,
      event: "conversation.created",
      payload: { value: 1 },
      status: "PENDING",
    },
  });
  return row.id;
}

describe.skipIf(!dbUp)("outbound subscription extra headers", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "WHH", slug: `whh-${process.pid}` },
    });
    tenantId = t.id;
    const mk = async (name: string, secret: string, kind = "generic") =>
      `vault:${
        (
          await suDb.vaultEntry.create({
            data: { tenantId, name, kind, secret: encryptJson(secret) },
            select: { id: true },
          })
        ).id
      }`;
    gatewayRef = await mk("gateway-secret", GATEWAY_SECRET);
    bearerRef = await mk("receiver-token", BEARER_TOKEN, "bearer_token");
    rotatedRef = await mk("gateway-rotated", ROTATED_SECRET);
    missingRef = await mk("about-to-go", "x");
    await suDb.vaultEntry.deleteMany({
      where: { id: BigInt(missingRef.slice("vault:".length)) },
    });
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "audit_logs",
        "outbound_webhook_deliveries",
        "webhook_subscriptions",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("a read shows a secret header by name and reference, never by value", async () => {
    const created = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/read"),
        events: ["conversation.created"],
        headers: gatewayHeaders(),
      },
      appDb,
    );
    expect(created.headers).toEqual([
      { name: "CF-Access-Client-Id", value: "client-2062", secretRef: null },
      { name: "CF-Access-Client-Secret", value: null, secretRef: gatewayRef },
      { name: "Authorization", value: null, secretRef: bearerRef },
    ]);
    const listed = await listWebhookSubscriptions(ctx(), appDb);
    expect(listed.find((s) => s.id === created.id)?.headers).toEqual(
      created.headers,
    );
    expectNoSecret(listed);
    const stored = await suDb.webhookSubscription.findUniqueOrThrow({
      where: { id: BigInt(created.id) },
    });
    expectNoSecret(stored);
  });

  test("a worker attempt sends every header, with the secret read from the vault", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/worker"),
        events: ["conversation.created"],
        headers: gatewayHeaders(),
      },
      appDb,
    );
    const deliveryId = await seedDelivery(BigInt(sub.id));
    const { fetchImpl, calls } = captureFetch(503);
    await processOutboundBatch({
      base: appDb,
      tenantId,
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.["cf-access-client-id"]).toBe("client-2062");
    expect(calls[0]?.["cf-access-client-secret"]).toBe(GATEWAY_SECRET);
    // A bearer-token credential goes out the way its type sends it.
    expect(calls[0]?.authorization).toBe(`Bearer ${BEARER_TOKEN}`);
    expect(calls[0]?.["x-fazerai-delivery"]).toBe(String(deliveryId));
    // The failed attempt's record carries nothing of what was sent.
    const row = await suDb.outboundWebhookDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
    });
    expect(row.status).toBe("PENDING");
    expectNoSecret(row);
    // Out of the queue: full jitter can make this retry due at once, and the next batch would take it.
    await suDb.outboundWebhookDelivery.update({
      where: { id: deliveryId },
      data: { status: "DEAD" },
    });
  });

  test("a secret header whose credential is gone fails the attempt by the header's name and sends nothing", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/gone"),
        events: ["conversation.created"],
        headers: [{ name: "X-Receiver-Key", secretRef: rotatedRef }],
      },
      appDb,
    );
    await suDb.vaultEntry.update({
      where: { id: BigInt(rotatedRef.slice("vault:".length)) },
      data: { status: "pending" },
    });
    try {
      const deliveryId = await seedDelivery(BigInt(sub.id));
      const { fetchImpl, calls } = captureFetch(204);
      await processOutboundBatch({
        base: appDb,
        tenantId,
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      expect(calls).toHaveLength(0);
      const row = await suDb.outboundWebhookDelivery.findUniqueOrThrow({
        where: { id: deliveryId },
      });
      expect(row.status).toBe("PENDING");
      expect(row.lastError).toContain('header "X-Receiver-Key"');
    } finally {
      await suDb.vaultEntry.update({
        where: { id: BigInt(rotatedRef.slice("vault:".length)) },
        data: { status: "active" },
      });
    }
  });

  test("the test send carries the same headers as a delivery", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/probe"),
        events: ["conversation.created"],
        headers: gatewayHeaders(),
      },
      appDb,
    );
    const original = globalThis.fetch;
    const { fetchImpl, calls } = captureFetch(204);
    globalThis.fetch = fetchImpl;
    let result: Awaited<ReturnType<typeof sendWebhookTest>>;
    try {
      result = await sendWebhookTest(ctx(), BigInt(sub.id), appDb);
    } finally {
      globalThis.fetch = original;
    }
    expect(result.ok).toBe(true);
    expect(calls[0]?.["cf-access-client-secret"]).toBe(GATEWAY_SECRET);
    expect(calls[0]?.authorization).toBe(`Bearer ${BEARER_TOKEN}`);
    expectNoSecret(result);
  });

  test("an update replaces the list, and the audit row says a value moved without carrying it", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/update"),
        events: ["conversation.created"],
        headers: gatewayHeaders(),
      },
      appDb,
    );
    const updated = await updateWebhookSubscription(
      ctx(),
      BigInt(sub.id),
      {
        headers: [
          { name: "CF-Access-Client-Id", value: "client-2062-v2" },
          { name: "CF-Access-Client-Secret", secretRef: rotatedRef },
        ],
      },
      appDb,
    );
    expect(updated.headers).toEqual([
      { name: "CF-Access-Client-Id", value: "client-2062-v2", secretRef: null },
      { name: "CF-Access-Client-Secret", value: null, secretRef: rotatedRef },
    ]);
    // Only the literal value moves: the projection is unchanged, and the row still has to exist.
    await updateWebhookSubscription(
      ctx(),
      BigInt(sub.id),
      {
        headers: [
          { name: "CF-Access-Client-Id", value: "client-2062-v3" },
          { name: "CF-Access-Client-Secret", secretRef: rotatedRef },
        ],
      },
      appDb,
    );
    const rows = await suDb.auditLog.findMany({
      where: { tenantId, target: `webhook:${sub.id}` },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "webhook.create",
      "webhook.update",
      "webhook.update",
    ]);
    expect(textOf(rows[2])).toContain("undisclosedChanged");
    expect(textOf(rows)).not.toContain("client-2062-v3");
    expectNoSecret(rows);
  });

  test("a write is refused before anything is stored", async () => {
    const before = (await listWebhookSubscriptions(ctx(), appDb)).length;
    for (const headers of [
      [{ name: "X-FazerAI-Signature", value: "1" }],
      [{ name: "X-Receiver-Key", secretRef: missingRef }],
    ]) {
      const refused = await createWebhookSubscription(
        ctx(),
        {
          url: outboundUrl("/refused"),
          events: ["conversation.created"],
          headers,
        },
        appDb,
      ).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(AppError);
      expect((refused as AppError).statusCode).toBe(400);
    }
    expect((await listWebhookSubscriptions(ctx(), appDb)).length).toBe(before);
    // The update asks the vault the same question: a reference to no entry is refused, by position.
    const kept = await createWebhookSubscription(
      ctx(),
      {
        url: outboundUrl("/kept"),
        events: ["conversation.created"],
        headers: [{ name: "X-Receiver-Key", secretRef: gatewayRef }],
      },
      appDb,
    );
    const refused = await updateWebhookSubscription(
      ctx(),
      BigInt(kept.id),
      { headers: [{ name: "X-Receiver-Key", secretRef: missingRef }] },
      appDb,
    ).catch((e: unknown) => e);
    expect((refused as AppError).field).toBe("headers.0.secretRef");
    const after = (await listWebhookSubscriptions(ctx(), appDb)).find(
      (s) => s.id === kept.id,
    );
    expect(after?.headers[0]?.secretRef).toBe(gatewayRef);
  });

  test("MCP takes a secret header by vault name, and neither the preview nor the result carries its value", async () => {
    const args = {
      url: outboundUrl("/mcp"),
      events: ["conversation.created"],
      headers: [
        { name: "CF-Access-Client-Id", value: "client-2062" },
        { name: "CF-Access-Client-Secret", secret_ref: "gateway-secret" },
      ],
    };
    const preview = await webhookCreate(principal(), args, { base: appDb });
    expectNoSecret(preview);
    const applied = await webhookCreate(
      principal(),
      { ...args, dry_run: false },
      { base: appDb },
    );
    expectNoSecret(applied);
    const created = (await listWebhookSubscriptions(ctx(), appDb)).find(
      (s) => s.url === args.url,
    );
    expect(created?.headers[1]).toEqual({
      name: "CF-Access-Client-Secret",
      value: null,
      secretRef: gatewayRef,
    });
    const diff = await webhookUpdate(
      principal(),
      {
        webhook_id: created?.id ?? "",
        headers: [
          { name: "CF-Access-Client-Secret", secret_ref: "gateway-rotated" },
        ],
      },
      { base: appDb },
    );
    expectNoSecret(diff);
    expect(textOf(diff)).toContain(rotatedRef);
  });
});
