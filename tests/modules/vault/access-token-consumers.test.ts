import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { asSuperAdminOn, runScopedOn, type TenantContext } from "@/lib/tenancy";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { checkContactAuthorization } from "@/modules/contact-auth/check";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { credentialCreate } from "@/modules/mcp/write";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { resolveInjectableCredentialEntry } from "@/modules/vault/injectable";
import {
  createVaultEntry,
  formatVaultRef,
  resolveVaultEntryForTurn,
  updateVaultEntry,
} from "@/modules/vault/service";
import { createWebhookSubscription } from "@/modules/webhooks/outbound/subscriptions";
import { sendWebhookTest } from "@/modules/webhooks/outbound/test";
import { processOutboundBatch } from "@/modules/webhooks/outbound/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { outboundUrl } from "@/tests/utils/outbound";

// Every sender that takes a header credential, with one that obtains its own token: the token goes
// where the entry says, and a 401 is answered with a renewed one.

const KIND = "oauth_client_credentials";
const CLIENT = { clientId: "client-abc-123", clientSecret: "MARKER_CLIENT_S" };
const TOKEN_URL = outboundUrl("/oauth/token", 20);
const API = outboundUrl("/api");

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

describe.if(dbUp)("senders of a token the credential obtains", () => {
  const appDb = app as PrismaClient;
  const suDb = su as PrismaClient;
  const realFetch = globalThis.fetch;
  let tenantId = 0n;
  let destId = 0n;
  let ref = "";
  let id = 0n;
  let seq = 0;
  let issued = 0;
  let revoked = new Set<string>();
  let calls: { headers: Headers; status: number }[] = [];
  const ctx = (tenant = tenantId): TenantContext => ({
    tenantId: tenant,
    userId: null,
    role: "TENANT_ADMIN",
  });

  beforeAll(async () => {
    const slug = `vatc-${process.pid}-${Date.now()}`;
    await asSuperAdminOn(suDb, async (db) => {
      const a = await db.tenant.create({ data: { name: slug, slug } });
      const b = await db.tenant.create({
        data: { name: `${slug}-b`, slug: `${slug}-b` },
      });
      tenantId = a.id;
      destId = b.id;
    });
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await suDb.$executeRaw`DELETE FROM tenants WHERE id IN (${tenantId}, ${destId})`;
    await su?.$disconnect();
    await app?.$disconnect();
  });
  beforeEach(async () => {
    issued = 0;
    revoked = new Set();
    calls = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith(TOKEN_URL)) {
        return Response.json({
          access_token: `issued-token-${++issued}`,
          expires_in: 3600,
        });
      }
      // A client another file of the same process left open.
      if (!String(input).startsWith(API))
        return realFetch(input as string, init);
      const headers = new Headers(init?.headers);
      const sent = JSON.stringify([...headers.entries()]);
      const status =
        [...revoked].some((t) => sent.includes(t)) ||
        !sent.includes("issued-token-")
          ? 401
          : 200;
      calls.push({ headers, status });
      return Response.json(
        { authorized: true, echo: sent.replaceAll('"', "'") },
        { status },
      );
    }) as unknown as typeof fetch;
    ({ id, ref } = await createVaultEntry(
      ctx(),
      {
        name: `cred-${++seq}`,
        kind: KIND,
        value: CLIENT,
        oauth: { tokenUrl: TOKEN_URL },
      },
      undefined,
      undefined,
      appDb,
    ));
  });

  const runTool = () =>
    runToolTest(
      ctx(),
      {
        definition: {
          method: "POST",
          urlTemplate: API,
          allowedHosts: [new URL(API).hostname],
          inputSchema: {},
          credentialRef: ref,
        },
        args: {},
      },
      appDb,
    );
  const statuses = () => calls.map((c) => c.status);

  test("an HTTP tool sends it, renews on a 401, and hands neither token to the model", async () => {
    const first = await runTool();
    expect(calls[0]?.headers.get("authorization")).toBe(
      "Bearer issued-token-1",
    );
    expect(JSON.stringify(first)).not.toContain("issued-token-1");

    revoked.add("issued-token-1");
    calls = [];
    const second = await runTool();
    expect(statuses()).toEqual([401, 200]);
    expect(calls[1]?.headers.get("authorization")).toBe(
      "Bearer issued-token-2",
    );
    expect(JSON.stringify(second)).not.toContain("issued-token");
  });

  test("an API that refuses every token gets two requests, not a loop", async () => {
    revoked.add("issued-token-");
    await runTool();
    expect(statuses()).toEqual([401, 401]);
    expect(issued).toBe(2);
  });

  test("a client the token endpoint refuses is reported as that, and nothing is sent to the API", async () => {
    const api = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).startsWith(TOKEN_URL)
        ? Response.json(
            { error: "invalid_client", detail: CLIENT.clientSecret },
            { status: 401 },
          )
        : api(input as string, init)) as unknown as typeof fetch;
    const err = await runTool().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("invalid_client");
    expect(err?.message).not.toContain(CLIENT.clientSecret);
    expect(calls).toHaveLength(0);
  });

  test("the header and the prefix are the ones the entry declares", async () => {
    await updateVaultEntry(ctx(), id, { paramName: "X-Access-Token" }, appDb);
    await runTool();
    expect(calls[0]?.headers.get("x-access-token")).toBe("issued-token-1");
    expect(calls[0]?.headers.get("authorization")).toBeNull();
    await updateVaultEntry(
      ctx(),
      id,
      {
        paramName: "Authorization",
        oauth: { tokenUrl: TOKEN_URL, tokenPrefix: "Token" },
      },
      appDb,
    );
    await runTool();
    expect(calls[1]?.headers.get("authorization")).toBe("Token issued-token-2");
  });

  test("the revision an open MCP client is kept by moves on an edit, not on a renewal", async () => {
    const revision = async () => {
      const r = await runScopedOn(appDb, ctx(), (db) =>
        resolveVaultEntryForTurn(db, ref),
      );
      return r.state === "ok" ? r.entry.revision : null;
    };
    const created = await revision();
    await resolveInjectableCredentialEntry(appDb, tenantId, ref);
    expect(await revision()).toBe(created);
    await updateVaultEntry(
      ctx(),
      id,
      { oauth: { tokenUrl: TOKEN_URL, scope: "write" } },
      appDb,
    );
    expect(await revision()).not.toBe(created);
  });

  // The token endpoint stops answering: every sender below holds a token the API has just refused.
  const tokenEndpointDown = () => {
    const api = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).startsWith(TOKEN_URL)
        ? new Response("down", { status: 503 })
        : api(input as string, init)) as unknown as typeof fetch;
  };

  test("a refused token that cannot be renewed is the credential's failure, not the customer's", async () => {
    await resolveInjectableCredentialEntry(appDb, tenantId, ref);
    revoked.add("issued-token-1");
    const credential = await resolveInjectableCredentialEntry(
      appDb,
      tenantId,
      ref,
    );
    tokenEndpointDown();
    const verdict = await checkContactAuthorization(
      { url: API, timeoutMs: 5_000 } as unknown as Parameters<
        typeof checkContactAuthorization
      >[0],
      { phone: "+5511999990000" } as unknown as Parameters<
        typeof checkContactAuthorization
      >[1],
      credential,
    );
    expect(statuses()).toEqual([401]);
    expect(verdict).toEqual({
      outcome: "error",
      reason: "credential_unavailable",
    });
    const err = await runTool().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("HTTP 503");
  });

  test("a delivery whose token cannot be renewed is retried, and says why", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: API,
        events: ["conversation.created"],
        headers: [{ name: "Authorization", secretRef: ref }],
      } as unknown as Parameters<typeof createWebhookSubscription>[1],
      appDb,
    );
    const { id: delivery } = await suDb.outboundWebhookDelivery.create({
      data: {
        tenantId,
        subscriptionId: BigInt(sub.id),
        event: "conversation.created",
        payload: {},
        status: "PENDING",
      },
    });
    const attempt = async () => {
      await suDb.outboundWebhookDelivery.update({
        where: { id: delivery },
        data: { nextAttemptAt: new Date(0) },
      });
      await processOutboundBatch({
        base: appDb,
        tenantId,
        fetchImpl: globalThis.fetch,
        assertSafe: async (u) => new URL(u),
      });
      const row = await suDb.outboundWebhookDelivery.findUniqueOrThrow({
        where: { id: delivery },
      });
      return [row.status, /HTTP 503/.test(row.lastError ?? "")];
    };
    await resolveInjectableCredentialEntry(appDb, tenantId, ref);
    revoked.add("issued-token-1");
    tokenEndpointDown();
    // The receiver refuses the token, and no other can be had.
    expect(await attempt()).toEqual(["PENDING", true]);
    // No token at all: the header is not reported as an empty credential.
    await updateVaultEntry(
      ctx(),
      id,
      { value: { ...CLIENT, clientId: "client-2" } },
      appDb,
    );
    expect(await attempt()).toEqual(["PENDING", true]);
  });

  test("contact authorization renews before it reads a 401 as a refusal", async () => {
    const credential = async () =>
      resolveInjectableCredentialEntry(appDb, tenantId, ref);
    await credential();
    revoked.add("issued-token-1");
    const verdict = await checkContactAuthorization(
      {
        enabled: true,
        url: API,
        timeoutMs: 5_000,
        cacheTtlSeconds: 0,
        failPolicy: "closed",
        denyMessage: null,
        includeMessageText: false,
        deniedAction: "silent",
      } as unknown as Parameters<typeof checkContactAuthorization>[0],
      {
        phone: "+5511999990000",
        identifier: null,
        name: "Ana",
      } as unknown as Parameters<typeof checkContactAuthorization>[1],
      await credential(),
    );
    expect(statuses()).toEqual([401, 200]);
    expect(verdict).toMatchObject({ outcome: "allowed" });
  });

  test("an outbound webhook sends it as a declared header and renews on a 401", async () => {
    const sub = await createWebhookSubscription(
      ctx(),
      {
        url: API,
        events: ["conversation.created"],
        headers: [
          { name: "Authorization", secretRef: ref },
          // The default prefix follows the header it is sent in, not the credential's own.
          { name: "X-Access-Token", secretRef: ref },
        ],
      } as unknown as Parameters<typeof createWebhookSubscription>[1],
      appDb,
    );
    await resolveInjectableCredentialEntry(appDb, tenantId, ref);
    revoked.add("issued-token-1");
    await sendWebhookTest(ctx(), BigInt(sub.id), appDb);
    expect(statuses()).toEqual([401, 200]);
    expect(calls[1]?.headers.get("authorization")).toBe(
      "Bearer issued-token-2",
    );
    expect(calls[1]?.headers.get("x-access-token")).toBe("issued-token-2");
  });

  test("credential_create makes a pending entry that only the client is missing from", async () => {
    const principal: VerifiedToken = {
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    };
    const args = {
      name: `mcp-${seq}`,
      kind: KIND,
      param_name: "X-Access-Token",
      oauth: { token_url: TOKEN_URL, client_auth: "basic", scope: "read" },
    };
    const refused = await credentialCreate(
      principal,
      { ...args, oauth: { token_url: "not a url" } },
      { base: appDb },
    );
    expect(refused.ok).toBe(false);
    const r = await credentialCreate(
      principal,
      { ...args, dry_run: false },
      { base: appDb },
    );
    expect(r.ok).toBe(true);
    const row = await suDb.vaultEntry.findFirstOrThrow({
      where: { tenantId, name: args.name },
    });
    expect(row).toMatchObject({
      status: "pending",
      paramName: "X-Access-Token",
      oauth: { tokenUrl: TOKEN_URL, clientAuth: "basic", scope: "read" },
    });
    await updateVaultEntry(ctx(), row.id, { value: CLIENT }, appDb);
    const got = await resolveInjectableCredentialEntry(
      appDb,
      tenantId,
      formatVaultRef(row.id),
    );
    expect(got).toMatchObject({
      value: "issued-token-1",
      paramName: "X-Access-Token",
    });
  });

  test("an exported agent carries the settings and no secret, and arrives asking for the client", async () => {
    await updateVaultEntry(
      ctx(),
      id,
      { paramName: "X-Access-Token", baseUrl: API },
      appDb,
    );
    await resolveInjectableCredentialEntry(appDb, tenantId, ref);
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: `Exported ${seq}`,
        systemPrompt: "x",
        modelConfig: {},
        settings: {},
      },
    });
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: `lookup_${seq}`,
        label: "Lookup",
        description: "x",
        method: "GET",
        // Called on the credential's base URL, without which the import drops the tool.
        urlTemplate: "/orders",
        allowedHosts: [new URL(API).hostname],
        headers: {},
        inputSchema: {},
        credentialRef: ref,
      },
    });
    await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: agent.id,
        source: "HTTP",
        toolDefinitionId: tool.id,
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    const bundle = await exportAgent(ctx(), agent.id, appDb, {
      includeComponents: true,
    });
    const text = JSON.stringify(bundle);
    for (const v of ["issued-token", CLIENT.clientId, CLIENT.clientSecret])
      expect(text).not.toContain(v);
    await importAgent(ctx(destId), JSON.parse(text), appDb);
    const row = await suDb.vaultEntry.findFirstOrThrow({
      where: { tenantId: destId, kind: KIND },
    });
    expect(row).toMatchObject({
      name: `cred-${seq}`,
      status: "pending",
      paramName: "X-Access-Token",
      baseUrl: API,
      oauth: { tokenUrl: TOKEN_URL },
    });
    expect(
      await suDb.toolDefinition.count({
        where: { tenantId: destId, name: `lookup_${seq}` },
      }),
    ).toBe(1);
  });
});
