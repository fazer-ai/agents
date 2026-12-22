import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { runActionTool } from "@/modules/proactive-messages/action";
import { proactiveDataReader } from "@/modules/proactive-messages/tool-data";
import {
  createToolDefinition,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// Which proactive message `{{proactive.<field>}}` reads (docs/proactive-messages.md, "The data in a tool
// the agent calls"), against the real database: the latest one the customer can still answer that
// carries every field.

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
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

const NOW = new Date("2026-12-22T15:00:00Z");
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

let tenantId = 0n;
let instanceId = 0n;
let otherInstanceId = 0n;
let integrationId = 0n;
let ctx: TenantContext;
let seq = 0;

async function send(
  conversationId: number,
  data: Record<string, unknown>,
  over: {
    sentAt?: Date;
    answerUntil?: Date | null;
    status?: string;
    instance?: bigint;
    cleared?: boolean;
  } = {},
) {
  const n = ++seq;
  const delivery = await suDb.inboundDelivery.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      dedupeKey: `d-${n}`,
      payload: over.cleared
        ? {}
        : ({ kind: "proactive_message", phone: "+1", data } as never),
      status: "PROCESSED",
    },
  });
  await suDb.proactiveDispatch.create({
    data: {
      tenantId,
      integrationInstanceId: integrationId,
      definitionKey: "k",
      eventId: `e-${n}`,
      inboundDeliveryId: delivery.id,
      status: over.status ?? "sent",
      chatwootInstanceId: over.instance ?? instanceId,
      chatwootConversationId: conversationId,
      sentAt: over.sentAt ?? hours(-1),
      answerUntil:
        over.answerUntil === undefined ? hours(24) : over.answerUntil,
    },
  });
}

const read = (conversationId: number, fields: string[]) =>
  proactiveDataReader({
    base: appDb,
    tenantId,
    chatwootInstanceId: instanceId,
    chatwootConversationId: conversationId,
    now: () => NOW,
  })(fields);

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { statusCode?: number; field?: string }) => ({
      status: e.statusCode,
      field: e.field,
    }),
  );

describe.skipIf(!dbUp)("the message a tool reads its data from", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "tool-data", slug: `tool-data-${Date.now()}` },
    });
    tenantId = t.id;
    ctx = { tenantId, userId: null, role: "TENANT_ADMIN" };
    instanceId = (
      await seedChatwootInstance(suDb, { tenantId, accountId: ++seq })
    ).id;
    otherInstanceId = (
      await seedChatwootInstance(suDb, { tenantId, accountId: ++seq })
    ).id;
    integrationId = (
      await suDb.integrationInstance.create({
        data: { tenantId, catalogType: "GENERIC", name: "erp" },
      })
    ).id;
  });
  afterAll(async () => {
    await suDb.tenant.delete({ where: { id: tenantId } });
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("the latest that carries every field, and only the fields asked for", async () => {
    await send(1, { id: 1, secret: "x" }, { sentAt: hours(-3) });
    await send(1, { id: 2, note: "n" }, { sentAt: hours(-2) });
    await send(1, { other: 3 }, { sentAt: hours(-1) });
    expect(await read(1, ["id"])).toEqual({ id: 2 });
    expect(await read(1, ["id", "secret"])).toEqual({ id: 1, secret: "x" });
    expect(await read(1, ["id", "other"])).toBeNull();
  });

  test("a closed window, a failed send, a cleared payload or another conversation answers nothing", async () => {
    await send(2, { id: 1 }, { answerUntil: hours(-1) });
    await send(2, { id: 2 }, { answerUntil: null });
    await send(2, { id: 3 }, { status: "failed" });
    await send(2, { id: 4 }, { cleared: true });
    await send(2, { id: 5 }, { instance: otherInstanceId });
    await send(3, { id: 6 });
    expect(await read(2, ["id"])).toBeNull();
    await send(2, { id: 7 }, { status: "read", sentAt: hours(-9) });
    expect(await read(2, ["id"])).toEqual({ id: 7 });
  });

  test("a save refuses a token that names no field, and a declared field under the prefix", async () => {
    const input = {
      name: "close_order",
      label: "Close order",
      method: "POST" as const,
      urlTemplate: "https://8.8.8.8/orders/{{proactive.order_id}}",
      allowedHosts: ["8.8.8.8"],
    };
    const { id } = await createToolDefinition(ctx, input as never, appDb);
    const save = (patch: Record<string, unknown>) =>
      refusal(updateToolDefinition(ctx, BigInt(id), patch as never, appDb));
    expect(
      (await save({ urlTemplate: "https://8.8.8.8/{{proactive.}}" }))?.status,
    ).toBe(400);
    expect(
      (
        await save({
          inputSchema: { "proactive.id": { type: "string", required: true } },
        })
      )?.status,
    ).toBe(400);
    expect(await save({ description: "Closes it." })).toBeNull();
  });

  test("a tool a button runs reads the clicked message's own data", async () => {
    const { id } = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "button_tool",
        label: "Button tool",
        method: "POST",
        urlTemplate: "https://8.8.8.8/x",
        allowedHosts: ["8.8.8.8"],
        body: {
          mode: "kv",
          rows: [{ key: "id", value: "{{proactive.id}}" }],
        },
      },
    });
    const code = await suDb.codeToolDefinition.create({
      data: {
        tenantId,
        name: "button_code",
        label: "Button code",
        description: "",
        code: "return context.proactive.id;",
      },
    });
    const real = globalThis.fetch;
    let body = "";
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const run = (kind: "http" | "code", toolId: bigint) =>
        runActionTool({
          tenantId,
          tool: { kind, id: String(toolId) },
          args: {},
          data: { id: 42 },
          timezone: "UTC",
          base: appDb,
        });
      expect((await run("http", id)).ok).toBe(true);
      expect(JSON.parse(body)).toEqual({ id: 42 });
      expect(await run("code", code.id)).toMatchObject({ ok: true });
    } finally {
      globalThis.fetch = real;
    }
  });
});
