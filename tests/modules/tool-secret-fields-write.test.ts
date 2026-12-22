import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { AppError } from "@/lib/errors";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { toolCreate, toolUpdate } from "@/modules/mcp/write-agents";
import {
  createToolDefinition,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { resolveCredentialFields } from "@/modules/vault/injectable";
import {
  createVaultEntry,
  listVaultEntryInfos,
  updateVaultEntry,
} from "@/modules/vault/service";
import { dbProbeFailed } from "@/tests/db-gate";

// The write side of `{{secret.<field>}}`: the `multi_field` credential kind, the tool
// write that refuses a placeholder the credential cannot answer, and the dry-run warning for a field
// the credential does not have.

const PUBLIC = "8.8.8.8";
const FIELDS = {
  cf_client_id: "fake-client-id",
  cf_client_secret: "fake-client-secret",
  api_token: "fake-api-token",
};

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

afterAll(async () => {
  await su?.$disconnect();
  await app?.$disconnect();
});

describe.skipIf(!dbUp)("multi_field credentials and {{secret.<field>}}", () => {
  const appDb = app as PrismaClient;
  let tenantId = 0n;
  let multiRef = "";
  let genericRef = "";
  let n = 0;
  const ctx = () => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN" as const,
  });
  const principal = (): VerifiedToken =>
    ({
      userId: null,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    }) as unknown as VerifiedToken;

  beforeAll(async () => {
    if (!su) return;
    const t = await su.tenant.create({
      data: { name: "SecretFields", slug: `secretfields-${process.pid}` },
    });
    tenantId = t.id;
    multiRef = (
      await createVaultEntry(
        ctx(),
        { name: "partner", value: FIELDS, kind: "multi_field" },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
    genericRef = (
      await createVaultEntry(
        ctx(),
        { name: "single", value: "abc123TOKEN", kind: "generic" },
        undefined,
        undefined,
        appDb,
      )
    ).ref;
  });

  afterAll(async () => {
    if (su && tenantId) {
      await su.$executeRawUnsafe(
        `DELETE FROM tool_definitions WHERE tenant_id = ${tenantId}`,
      );
      await su.$executeRawUnsafe(
        `DELETE FROM vault_entries WHERE tenant_id = ${tenantId}`,
      );
      await su.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    }
  });

  const create = (over: Record<string, unknown> = {}) => {
    n += 1;
    return toolCreate(
      principal(),
      {
        name: `partner_${n}`,
        url_template: `https://${PUBLIC}/v1/thing`,
        allowed_hosts: [PUBLIC],
        method: "GET",
        ...over,
      } as Parameters<typeof toolCreate>[1],
      { base: appDb },
    );
  };
  const warningsOf = (r: Awaited<ReturnType<typeof toolCreate>>): string[] =>
    r.ok ? ((r.data as { warnings?: string[] }).warnings ?? []) : [];
  const errorOf = (r: Awaited<ReturnType<typeof toolCreate>>): string =>
    r.ok ? "" : JSON.stringify(r);

  test("the vault lists a multi_field entry's field NAMES and never a value", async () => {
    const infos = await listVaultEntryInfos(ctx(), appDb);
    const partner = infos.find((i) => i.name === "partner");
    expect(partner?.fieldNames).toEqual(Object.keys(FIELDS));
    expect(infos.find((i) => i.name === "single")?.fieldNames).toBeNull();
    const wire = JSON.stringify(infos);
    for (const v of Object.values(FIELDS)) expect(wire).not.toContain(v);
  });

  test("the vault refuses a multi_field value it could not address field by field", async () => {
    const bad: unknown[] = [
      {},
      "a-plain-string",
      { "has-dash": "long-enough-value" },
      { "has.dot": "long-enough-value" },
      { ok: "" },
      { ok: " padded " },
      { ok: "short1" },
      Object.fromEntries(
        Array.from({ length: 21 }, (_, i) => [`f${i}`, "long-enough-value"]),
      ),
    ];
    for (const value of bad) {
      await expect(
        createVaultEntry(
          ctx(),
          {
            name: `bad-${n++}`,
            value: value as Record<string, string>,
            kind: "multi_field",
          },
          undefined,
          undefined,
          appDb,
        ),
      ).rejects.toThrow();
    }
  });

  test("the runtime resolver hands out the fields of a multi_field entry only", async () => {
    expect(await resolveCredentialFields(appDb, tenantId, multiRef)).toEqual(
      FIELDS,
    );
    expect(
      await resolveCredentialFields(appDb, tenantId, genericRef),
    ).toBeNull();
    // Another object-valued kind is not a field source: an OAuth app's client secret must not
    // become readable through a template.
    const oauth = await createVaultEntry(
      ctx(),
      {
        name: "oauth-app",
        value: { clientId: "client-id-1", clientSecret: "client-secret-1" },
        kind: "google_oauth",
      },
      undefined,
      undefined,
      appDb,
    );
    expect(
      await resolveCredentialFields(appDb, tenantId, oauth.ref),
    ).toBeNull();
  });

  test("three {{secret.<field>}} headers on one credential write cleanly, preview and apply", async () => {
    for (const dry_run of [undefined, false]) {
      const r = await create({
        credential_ref: multiRef,
        headers: {
          "CF-Access-Client-Id": "{{secret.cf_client_id}}",
          "CF-Access-Client-Secret": "{{secret.cf_client_secret}}",
          Authorization: "Bearer {{secret.api_token}}",
        },
        dry_run,
      });
      expect(errorOf(r)).toBe("");
      expect(warningsOf(r)).toEqual([]);
    }
  });

  test("a field the credential lacks is flagged in the create AND update previews, and nothing is written", async () => {
    const before = await su?.toolDefinition.count({ where: { tenantId } });
    const r = await create({
      credential_ref: multiRef,
      headers: { "X-Holdout": "antes{{secret.campo_inexistente}}depois" },
    });
    expect(r.ok).toBe(true);
    expect(warningsOf(r).join("\n")).toContain('"campo_inexistente"');
    expect(await su?.toolDefinition.count({ where: { tenantId } })).toBe(
      before,
    );

    const saved = await createToolDefinition(
      ctx(),
      {
        name: `saved_${n++}`,
        label: "saved",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { "X-Present": "{{secret.api_token}}" },
        credentialRef: multiRef,
      },
      appDb,
    );
    const u = await toolUpdate(
      principal(),
      {
        tool_id: String(saved.id),
        headers: { "X-Holdout": "antes{{secret.campo_inexistente}}depois" },
      } as Parameters<typeof toolUpdate>[1],
      { base: appDb },
    );
    expect(u.ok).toBe(true);
    expect(warningsOf(u).join("\n")).toContain('"campo_inexistente"');
    const after = await su?.toolDefinition.findUnique({
      where: { id: BigInt(saved.id) },
    });
    expect(after?.headers).toEqual({ "X-Present": "{{secret.api_token}}" });
  });

  test("{{secret}} on a multi_field credential is refused on create and on update", async () => {
    for (const dry_run of [undefined, false]) {
      const r = await create({
        credential_ref: multiRef,
        headers: { "X-Whole": "{{secret}}" },
        dry_run,
      });
      expect(r.ok).toBe(false);
      expect(errorOf(r)).toContain("several fields");
    }
    const saved = await createToolDefinition(
      ctx(),
      {
        name: `whole_${n++}`,
        label: "whole",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { "X-Present": "{{secret.api_token}}" },
        credentialRef: multiRef,
      },
      appDb,
    );
    for (const dry_run of [undefined, false]) {
      const u = await toolUpdate(
        principal(),
        {
          tool_id: String(saved.id),
          headers: { "X-Whole": "{{secret}}" },
          dry_run,
        } as Parameters<typeof toolUpdate>[1],
        { base: appDb },
      );
      expect(u.ok).toBe(false);
    }
    const after = await su?.toolDefinition.findUnique({
      where: { id: BigInt(saved.id) },
    });
    expect(after?.headers).toEqual({ "X-Present": "{{secret.api_token}}" });
  });

  test("a stored non-string header and a relative URL's base are read as the runtime reads them", async () => {
    const r = await create({
      credential_ref: multiRef,
      headers: { "X-Whole": ["{{secret}}"] },
      dry_run: false,
    });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toContain("several fields");
    const based = await createVaultEntry(
      ctx(),
      {
        name: "partner-based",
        value: FIELDS,
        kind: "multi_field",
        baseUrl: `https://${PUBLIC}/{{secret}}`,
      },
      undefined,
      undefined,
      appDb,
    );
    const rel = await create({
      credential_ref: based.ref,
      url_template: "/orders",
      allowed_hosts: [],
      dry_run: false,
    });
    expect(rel.ok).toBe(false);
    expect(errorOf(rel)).toContain("several fields");
  });

  test("a multi_field entry whose value does not decrypt refuses the tool write", async () => {
    const broken = await createVaultEntry(
      ctx(),
      { name: "broken", value: FIELDS, kind: "multi_field" },
      undefined,
      undefined,
      appDb,
    );
    await su?.$executeRawUnsafe(
      `UPDATE vault_entries SET secret = 'unreadable' WHERE id = ${broken.id}`,
    );
    const r = await create({
      credential_ref: broken.ref,
      headers: { "X-A": "{{secret.api_token}}" },
      dry_run: false,
    });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toContain("cannot be read");
    // No placeholder at all: the attachment alone is refused, since every call with it fails.
    const bare = await create({
      credential_ref: broken.ref,
      headers: { "X-A": "fixed" },
      dry_run: false,
    });
    expect(bare.ok).toBe(false);
    expect(errorOf(bare)).toContain("cannot be read");
  });

  test("the editor's test run refuses {{secret}} on a multi_field credential before sending", async () => {
    let calls = 0;
    const never = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await expect(
      runToolTest(
        ctx(),
        {
          definition: {
            method: "POST",
            urlTemplate: `https://${PUBLIC}/v1/thing`,
            allowedHosts: [PUBLIC],
            headers: { "X-Whole": "{{secret}}" },
            credentialRef: multiRef,
          },
        },
        appDb,
        { fetchImpl: never },
      ),
    ).rejects.toThrow(/several fields/);
    expect(calls).toBe(0);
  });

  test("switching a {{secret.<field>}} tool to a single-value credential is refused", async () => {
    const saved = await createToolDefinition(
      ctx(),
      {
        name: `switch_${n++}`,
        label: "switch",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { "X-Present": "{{secret.api_token}}" },
        credentialRef: multiRef,
      },
      appDb,
    );
    const u = await toolUpdate(
      principal(),
      {
        tool_id: String(saved.id),
        credential_ref: genericRef,
        dry_run: false,
      } as Parameters<typeof toolUpdate>[1],
      { base: appDb },
    );
    expect(u.ok).toBe(false);
    expect(errorOf(u)).toContain("generic");
  });

  test("a field in the host is refused at the write as an interpolated origin", async () => {
    const r = await create({
      credential_ref: multiRef,
      url_template: "https://{{secret.cf_client_id}}.partner.example/v1",
      allowed_hosts: [],
      dry_run: false,
    });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toContain("host");
  });

  test("a multi_field credential no template names is warned about, with the field syntax", async () => {
    const r = await create({ credential_ref: multiRef });
    expect(r.ok).toBe(true);
    const w = warningsOf(r).join("\n");
    expect(w).toContain("never sent");
    expect(w).toContain("{{secret.<field>}}");
  });

  test("a single-value tool with {{secret}} writes exactly as before", async () => {
    const r = await create({
      credential_ref: genericRef,
      headers: { Authorization: "Bearer {{secret}}" },
      dry_run: false,
    });
    expect(errorOf(r)).toBe("");
    expect(warningsOf(r)).toEqual([]);
  });

  test("renaming the fields re-lists them, and a field a tool still names is then warned about", async () => {
    const { id } = await createVaultEntry(
      ctx(),
      {
        name: "rotating",
        value: { a_field: "value-aaaaaa" },
        kind: "multi_field",
      },
      undefined,
      undefined,
      appDb,
    );
    await updateVaultEntry(
      ctx(),
      id,
      { value: { b_field: "value-bbbbbb" } },
      appDb,
    );
    const infos = await listVaultEntryInfos(ctx(), appDb);
    expect(infos.find((i) => i.name === "rotating")?.fieldNames).toEqual([
      "b_field",
    ]);
    const r = await create({
      credential_ref: `vault:${id}`,
      headers: { "X-A": "{{secret.a_field}}" },
    });
    expect(warningsOf(r).join("\n")).toContain('"a_field"');
  });

  test("the editor's test run sends the fields and hands back neither view with a value in it", async () => {
    let sent: Record<string, string> = {};
    const echo = (async (_url: string, init: RequestInit) => {
      sent = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ echoed: sent, public: "visible" }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const r = await runToolTest(
      ctx(),
      {
        definition: {
          method: "GET",
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          allowedHosts: [PUBLIC],
          headers: {
            "CF-Access-Client-Id": "{{secret.cf_client_id}}",
            Authorization: "Bearer {{secret.api_token}}",
          },
          credentialRef: multiRef,
        },
      },
      appDb,
      { fetchImpl: echo },
    );
    expect(sent["CF-Access-Client-Id"]).toBe(FIELDS.cf_client_id);
    expect(sent.Authorization).toBe(`Bearer ${FIELDS.api_token}`);
    for (const v of Object.values(FIELDS)) {
      expect(r.raw).not.toContain(v);
      expect(r.modelText).not.toContain(v);
    }
    expect(r.raw).toContain("visible");
  });

  test("the editor's raw view, cut at its own cap, does not end on the start of a value", async () => {
    // The raw view keeps 100,000 characters, so this body ends five characters into the value.
    const body = `${"x".repeat(100_000 - 5)}${FIELDS.api_token}tail`;
    const r = await runToolTest(
      ctx(),
      {
        definition: {
          method: "GET",
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          allowedHosts: [PUBLIC],
          headers: { Authorization: "Bearer {{secret.api_token}}" },
          credentialRef: multiRef,
        },
      },
      appDb,
      {
        fetchImpl: (async () => new Response(body)) as unknown as typeof fetch,
      },
    );
    expect(r.rawClipped).toBe(true);
    expect(r.raw.endsWith("x‹redacted›")).toBe(true);
  });

  test("the agent export carries the reference and the templates, never a field value", async () => {
    const tool = await createToolDefinition(
      ctx(),
      {
        name: `exported_${n++}`,
        label: "exported",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: {
          "CF-Access-Client-Id": "{{secret.cf_client_id}}",
          "CF-Access-Client-Secret": "{{secret.cf_client_secret}}",
          Authorization: "Bearer {{secret.api_token}}",
        },
        credentialRef: multiRef,
      },
      appDb,
    );
    const agent = await su?.agent.create({
      data: { tenantId, name: `exp-${n++}`, systemPrompt: "x" },
    });
    await su?.agentToolSelection.create({
      data: {
        tenantId,
        agentId: agent?.id as bigint,
        source: "HTTP",
        toolDefinitionId: BigInt(tool.id),
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    const bundle = JSON.stringify(
      await exportAgent(ctx(), agent?.id as bigint, appDb, {
        includeComponents: true,
      }),
    );
    expect(bundle).toContain("{{secret.cf_client_id}}");
    expect(bundle).toContain("Bearer {{secret.api_token}}");
    for (const v of Object.values(FIELDS)) expect(bundle).not.toContain(v);
  });

  test("a short field value is refused under its own path, so a field named `name` is never the credential's name", async () => {
    const err = await createVaultEntry(
      ctx(),
      {
        name: `short-${n++}`,
        value: { name: "seven77" },
        kind: "multi_field",
      },
      undefined,
      undefined,
      appDb,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).field).toBe("value.name");
    expect((err as AppError).message).toContain("at least 8");
  });

  test("a stored map with a non-string value lists no fields, resolves to none and refuses the tool write", async () => {
    const odd = await createVaultEntry(
      ctx(),
      { name: `odd-${n++}`, value: FIELDS, kind: "multi_field" },
      undefined,
      undefined,
      appDb,
    );
    await su?.vaultEntry.update({
      where: { id: BigInt(odd.id) },
      data: { secret: encryptJson({ api_token: FIELDS.api_token, pin: 5 }) },
    });
    const info = (await listVaultEntryInfos(ctx(), appDb)).find(
      (i) => `vault:${i.id}` === odd.ref,
    );
    expect(info?.fieldNames).toBeNull();
    expect(await resolveCredentialFields(appDb, tenantId, odd.ref)).toBeNull();
    const r = await create({
      credential_ref: odd.ref,
      headers: { "X-A": "{{secret.api_token}}" },
      dry_run: false,
    });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toContain("cannot be read");
  });

  test("{{secret.<field>}} with no credential attached is refused, and a bare {{secret}} keeps its old behavior", async () => {
    const field = await create({
      headers: { "X-A": "{{secret.api_token}}" },
      dry_run: false,
    });
    expect(field.ok).toBe(false);
    expect(errorOf(field)).toContain("no credential attached");
    const bare = await create({
      headers: { "X-A": "{{secret}}" },
      dry_run: false,
    });
    expect(bare.ok).toBe(true);
    // Detaching the credential from a tool that reads a field is refused the same way.
    const saved = await createToolDefinition(
      ctx(),
      {
        name: `detach_${n++}`,
        label: "detach",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { "X-A": "{{secret.api_token}}" },
        credentialRef: multiRef,
      },
      appDb,
    );
    const detached = await toolUpdate(
      principal(),
      {
        tool_id: String(saved.id),
        credential_ref: null,
        dry_run: false,
      } as Parameters<typeof toolUpdate>[1],
      { base: appDb },
    );
    expect(detached.ok).toBe(false);
    expect(errorOf(detached)).toContain("no credential attached");
  });

  test("the editor's test run refuses {{secret.<field>}} with no credential before sending", async () => {
    let calls = 0;
    const never = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await expect(
      runToolTest(
        ctx(),
        {
          definition: {
            method: "GET",
            urlTemplate: `https://${PUBLIC}/v1/thing`,
            allowedHosts: [PUBLIC],
            headers: { "X-A": "{{secret.api_token}}" },
          },
        },
        appDb,
        { fetchImpl: never },
      ),
    ).rejects.toThrow(/no credential attached/);
    expect(calls).toBe(0);
  });

  test("the editor's test run refuses a credential deleted or unreadable since it was picked, before sending", async () => {
    let calls = 0;
    const never = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const gone = await createVaultEntry(
      ctx(),
      { name: `gone-${n++}`, value: FIELDS, kind: "multi_field" },
      undefined,
      undefined,
      appDb,
    );
    const odd = await createVaultEntry(
      ctx(),
      { name: `odd-run-${n++}`, value: FIELDS, kind: "multi_field" },
      undefined,
      undefined,
      appDb,
    );
    await su?.vaultEntry.delete({ where: { id: BigInt(gone.id) } });
    await su?.vaultEntry.update({
      where: { id: BigInt(odd.id) },
      data: { secret: encryptJson({ api_token: FIELDS.api_token, pin: 5 }) },
    });
    for (const ref of [gone.ref, odd.ref]) {
      await expect(
        runToolTest(
          ctx(),
          {
            definition: {
              method: "POST",
              urlTemplate: `https://${PUBLIC}/v1/thing`,
              allowedHosts: [PUBLIC],
              headers: { "X-A": "{{secret.api_token}}" },
              credentialRef: ref,
            },
          },
          appDb,
          { fetchImpl: never },
        ),
      ).rejects.toBeInstanceOf(AppError);
    }
    expect(calls).toBe(0);
  });

  test("the editor's test run refuses a reference no reader parses, without echoing it, before sending", async () => {
    let calls = 0;
    const never = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    for (const ref of ["vault:abc", "sk-live-not-a-reference"]) {
      const run = runToolTest(
        ctx(),
        {
          definition: {
            method: "POST",
            urlTemplate: `https://${PUBLIC}/v1/thing`,
            allowedHosts: [PUBLIC],
            headers: { "X-A": "{{secret.api_token}}" },
            credentialRef: ref,
          },
        },
        appDb,
        { fetchImpl: never },
      );
      await expect(run).rejects.toThrow(/not a vault reference/);
      await expect(run).rejects.not.toThrow(ref);
    }
    expect(calls).toBe(0);
  });

  test("a credential the store cannot inject is 500: it is ours, not the definition's", async () => {
    const err = await runToolTest(
      ctx(),
      {
        definition: {
          method: "GET",
          urlTemplate: `https://${PUBLIC}/v1/thing`,
          allowedHosts: [PUBLIC],
          headers: { Authorization: "Bearer {{secret}}" },
          credentialRef: genericRef,
        },
      },
      appDb,
      {
        fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
        resolveCredentialImpl: async () => {
          throw new Error("db down");
        },
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(500);
    expect((err as AppError).message).toContain("db down");
  });

  test("the editor's test run takes a reference only in the spelling the save accepts, before sending", async () => {
    let calls = 0;
    const never = (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    for (const ref of [
      multiRef.replace("vault:", "vault: "),
      multiRef.replace("vault:", "vault:+"),
    ]) {
      await expect(
        runToolTest(
          ctx(),
          {
            definition: {
              method: "POST",
              urlTemplate: `https://${PUBLIC}/v1/thing`,
              allowedHosts: [PUBLIC],
              headers: { Authorization: "Bearer {{secret.api_token}}" },
              credentialRef: ref,
            },
          },
          appDb,
          { fetchImpl: never },
        ),
      ).rejects.toThrow(/not a vault reference/);
    }
    expect(calls).toBe(0);
  });

  test("the missing-field warning reads the body only when the method sends it", async () => {
    const r = await create({
      credential_ref: multiRef,
      headers: { "X-A": "{{secret.api_token}}" },
      body: { mode: "raw", raw: '{"t":"{{secret.removed_field}}"}' },
    });
    expect(warningsOf(r).join(" ")).not.toContain("removed_field");
    const post = await create({
      method: "POST",
      credential_ref: multiRef,
      headers: { "X-A": "{{secret.api_token}}" },
      body: { mode: "raw", raw: '{"t":"{{secret.removed_field}}"}' },
    });
    expect(warningsOf(post).join(" ")).toContain("removed_field");
  });

  test("a body the method never sends is not judged, until the method sends it", async () => {
    const saved = await createToolDefinition(
      ctx(),
      {
        name: `getbody_${n++}`,
        label: "getbody",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { "X-A": "{{secret.api_token}}" },
        body: { mode: "raw", raw: '{"t":"{{secret}}"}' },
        credentialRef: multiRef,
      },
      appDb,
    );
    const toPost = await toolUpdate(
      principal(),
      {
        tool_id: String(saved.id),
        method: "POST",
        dry_run: false,
      } as Parameters<typeof toolUpdate>[1],
      { base: appDb },
    );
    expect(toPost.ok).toBe(false);
    expect(errorOf(toPost)).toContain("several fields");
  });

  test.each([
    ["{{secret.api_token}}", "httpToolSecretUnusable"],
    ["{{proactive.}}", "httpToolProactiveUnusable"],
  ])(
    "the agent import skips a tool whose placeholder %s cannot be served, and says so",
    async (placeholder, code) => {
      const bundle = {
        version: 1,
        kind: "fazer-ai.agent",
        agent: {
          name: `Imported-${n++}`,
          systemPrompt: "p",
          modelConfig: {},
          settings: {},
          transferWithSummary: false,
          businessHours: null,
          followUpHours: null,
          tools: [],
          credentials: [{ name: "single", kind: "generic" }],
        },
        components: {
          mcpServers: [],
          integrations: [],
          knowledgeBases: [],
          httpTools: [
            {
              name: `imported_field_${n++}`,
              label: "Imported",
              description: null,
              method: "GET",
              urlTemplate: `https://${PUBLIC}/v1/thing`,
              allowedHosts: [PUBLIC],
              headers: { "X-A": placeholder },
              inputSchema: {},
              outputSchema: {},
              body: {},
              credentialRef: "single",
              riskTier: "medium",
              ackEnabled: false,
            },
          ],
        },
      };
      const before = await su?.toolDefinition.count({ where: { tenantId } });
      const r = await importAgent(
        ctx(),
        bundle as unknown as Parameters<typeof importAgent>[1],
        appDb,
      );
      expect(r.warnings.map((w) => w.code)).toContain(code as never);
      expect(await su?.toolDefinition.count({ where: { tenantId } })).toBe(
        before,
      );
    },
  );
  test("a patch that only changes the credential reads a legacy {secret} as the runtime does", async () => {
    // A row from before the write normalized single braces: `buildHttpTool` still sends `{secret}`.
    const legacy = await su?.toolDefinition.create({
      data: {
        tenantId,
        name: `legacy_${n++}`,
        label: "legacy",
        method: "GET",
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        headers: { Authorization: "Bearer {secret}" },
        credentialRef: genericRef,
      },
    });
    const id = legacy?.id as bigint;
    await expect(
      updateToolDefinition(ctx(), id, { credentialRef: multiRef }, appDb),
    ).rejects.toThrow("several fields");
    for (const dry_run of [undefined, false]) {
      const u = await toolUpdate(
        principal(),
        {
          tool_id: String(id),
          credential_ref: multiRef,
          dry_run,
        } as Parameters<typeof toolUpdate>[1],
        { base: appDb },
      );
      expect(errorOf(u)).toContain("several fields");
    }
    const kept = await su?.toolDefinition.findUnique({ where: { id } });
    expect(kept?.credentialRef).toBe(genericRef);
    expect(kept?.headers).toEqual({ Authorization: "Bearer {secret}" });
    const other = await createVaultEntry(
      ctx(),
      { name: `single-${n++}`, value: "otherTOKEN123", kind: "generic" },
      undefined,
      undefined,
      appDb,
    );
    const moved = await updateToolDefinition(
      ctx(),
      id,
      { credentialRef: other.ref },
      appDb,
    );
    expect(moved.credentialRef).toBe(other.ref);
  });

  test("a relative URL is refused when the credential's base URL puts a field in the host", async () => {
    const hostBased = await createVaultEntry(
      ctx(),
      {
        name: `host-based-${n++}`,
        value: FIELDS,
        kind: "multi_field",
        baseUrl: "https://{{secret.cf_client_id}}.partner.example",
      },
      undefined,
      undefined,
      appDb,
    );
    const pathBased = await createVaultEntry(
      ctx(),
      {
        name: `path-based-${n++}`,
        value: FIELDS,
        kind: "multi_field",
        baseUrl: `https://${PUBLIC}/{{secret.cf_client_id}}`,
      },
      undefined,
      undefined,
      appDb,
    );
    const relative = {
      label: "relative",
      method: "GET" as const,
      urlTemplate: "/v1/thing",
      allowedHosts: [],
      headers: { "X-A": "{{secret.api_token}}" },
    };
    // The refusal is about the pair (template and credential), so it names neither input: an
    // operator who switches to an absolute URL must not keep an error on the credential picker.
    const refused = await createToolDefinition(
      ctx(),
      { ...relative, name: `host_${n++}`, credentialRef: hostBased.ref },
      appDb,
    ).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(AppError);
    expect((refused as AppError).message).toContain("origin");
    expect((refused as AppError).field).toBeUndefined();
    for (const dry_run of [undefined, false]) {
      const r = await create({
        credential_ref: hostBased.ref,
        url_template: "/v1/thing",
        allowed_hosts: [],
        headers: { "X-A": "{{secret.api_token}}" },
        dry_run,
      });
      expect(errorOf(r)).toContain("origin");
    }
    const saved = await createToolDefinition(
      ctx(),
      { ...relative, name: `path_${n++}`, credentialRef: pathBased.ref },
      appDb,
    );
    await expect(
      updateToolDefinition(
        ctx(),
        BigInt(saved.id),
        { credentialRef: hostBased.ref },
        appDb,
      ),
    ).rejects.toThrow("origin");
    for (const dry_run of [undefined, false]) {
      const u = await toolUpdate(
        principal(),
        {
          tool_id: String(saved.id),
          credential_ref: hostBased.ref,
          dry_run,
        } as Parameters<typeof toolUpdate>[1],
        { base: appDb },
      );
      expect(errorOf(u)).toContain("origin");
    }
    const kept = await su?.toolDefinition.findUnique({
      where: { id: BigInt(saved.id) },
    });
    expect(kept?.credentialRef).toBe(pathBased.ref);
    const absolute = await createToolDefinition(
      ctx(),
      {
        ...relative,
        name: `absolute_${n++}`,
        urlTemplate: `https://${PUBLIC}/v1/thing`,
        allowedHosts: [PUBLIC],
        credentialRef: hostBased.ref,
      },
      appDb,
    );
    expect(absolute.credentialRef).toBe(hostBased.ref);
  });

  test("the agent import skips a relative tool whose credential's base URL puts a field in the host", async () => {
    const credName = `host-import-${n++}`;
    await createVaultEntry(
      ctx(),
      {
        name: credName,
        value: FIELDS,
        kind: "multi_field",
        baseUrl: "https://{{secret.cf_client_id}}.partner.example",
      },
      undefined,
      undefined,
      appDb,
    );
    const bundle = {
      version: 1,
      kind: "fazer-ai.agent",
      agent: {
        name: `Imported-${n++}`,
        systemPrompt: "p",
        modelConfig: {},
        settings: {},
        transferWithSummary: false,
        businessHours: null,
        followUpHours: null,
        tools: [],
        credentials: [{ name: credName, kind: "multi_field" }],
      },
      components: {
        mcpServers: [],
        integrations: [],
        knowledgeBases: [],
        httpTools: [
          {
            name: `imported_host_${n++}`,
            label: "Imported",
            description: null,
            method: "GET",
            urlTemplate: "/v1/thing",
            allowedHosts: [],
            headers: { "X-A": "{{secret.api_token}}" },
            inputSchema: {},
            outputSchema: {},
            body: {},
            credentialRef: credName,
            riskTier: "medium",
            ackEnabled: false,
          },
        ],
      },
    };
    const before = await su?.toolDefinition.count({ where: { tenantId } });
    const r = await importAgent(
      ctx(),
      bundle as unknown as Parameters<typeof importAgent>[1],
      appDb,
    );
    expect(r.warnings.map((w) => w.code)).toContain(
      "httpToolUrlTemplateUnusable",
    );
    expect(await su?.toolDefinition.count({ where: { tenantId } })).toBe(
      before,
    );
  });
});
