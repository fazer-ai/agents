import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import jpeg from "jpeg-js";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  extractInboundFile,
  extractPlaygroundFile,
} from "@/modules/vision/service";
import type { VisionConfig } from "@/modules/vision/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// Every vision call names the end user behind it with an opaque id, in the field each provider reads
// for abuse attribution: a provider that cannot tell one end user from the whole account restricts
// the account. The id is the same for the same contact in every conversation, different for another
// contact, and never carries a contact attribute. Providers without such a field get nothing, because
// a server that refuses an unknown field leaves the file unread.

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

const PHONE = "+5500900000041";
const EMAIL = "contato41@example.com";
const NAME = "Contato Quarenta e Um";
const ID_FIELDS = ["safety_identifier", "user", "metadata"] as const;

function reply(provider: string): unknown {
  if (provider === "anthropic")
    return { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
  if (provider === "gemini")
    return {
      candidates: [
        { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
      ],
    };
  return { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
}

function capture(provider: string) {
  const bodies: Array<Record<string, unknown>> = [];
  const impl = (async (_url: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse((init?.body as string) ?? "{}"));
    return new Response(JSON.stringify(reply(provider)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { bodies, impl };
}

function idOf(provider: string, body: Record<string, unknown>): unknown {
  if (provider === "anthropic")
    return (body.metadata as { user_id?: unknown } | undefined)?.user_id;
  if (provider === "openrouter") return body.user;
  return body.safety_identifier;
}

const photo = jpeg.encode(
  { data: new Uint8Array(8 * 8 * 4).fill(128), width: 8, height: 8 },
  70,
).data as Buffer;

const client = async () =>
  ({
    downloadAttachment: async () => ({
      bytes: photo.buffer.slice(
        photo.byteOffset,
        photo.byteOffset + photo.byteLength,
      ),
      contentType: "image/jpeg",
    }),
    updateAttachmentMeta: async () => ({}),
  }) as unknown as ChatwootClient;

const tenants: bigint[] = [];

async function seedTenant(label: string) {
  const t = await suDb.tenant.create({
    data: { name: label, slug: `vision-euid-${label}-${process.pid}` },
  });
  tenants.push(t.id);
  const inst = await seedChatwootInstance(suDb, {
    tenantId: t.id,
    accountId: 41,
    baseUrl: `https://vision-euid-${label}.example.com`,
    adminToken: encryptJson("ADMIN"),
  });
  const key = await suDb.vaultEntry.create({
    data: { tenantId: t.id, name: "vision", secret: encryptJson("sk-test") },
    select: { id: true },
  });
  return { tenantId: t.id, instanceId: inst.id, keyRef: `vault:${key.id}` };
}

async function seedConversation(
  s: { tenantId: bigint; instanceId: bigint },
  chatwootConversationId: number,
  chatwootContactId: number | null,
) {
  let contactId: bigint | null = null;
  if (chatwootContactId !== null) {
    const existing = await suDb.contact.findFirst({
      where: {
        tenantId: s.tenantId,
        chatwootInstanceId: s.instanceId,
        chatwootContactId,
      },
    });
    contactId =
      existing?.id ??
      (
        await suDb.contact.create({
          data: {
            tenantId: s.tenantId,
            chatwootInstanceId: s.instanceId,
            chatwootContactId,
            name: NAME,
            phone: PHONE,
            email: EMAIL,
          },
        })
      ).id;
  }
  await suDb.conversation.create({
    data: {
      tenantId: s.tenantId,
      chatwootInstanceId: s.instanceId,
      chatwootConversationId,
      status: "pending",
      threadId: `${s.tenantId}:${s.instanceId}:${chatwootConversationId}`,
      contactId,
    },
  });
}

let next = 500;
async function readAs(
  s: { tenantId: bigint; instanceId: bigint; keyRef: string },
  provider: string,
  conversationId: number,
) {
  const { bodies, impl } = capture(provider);
  next += 1;
  const cfg = {
    enabled: true,
    provider,
    model: "m",
    credentialRef: s.keyRef,
    baseURL:
      provider === "openai-compatible" ? "https://vl.example.com/v1" : null,
    extractionPrompt: "descreva",
    maxOutputTokens: null,
    reasoningEffort: null,
  } as unknown as VisionConfig;
  const out = await extractInboundFile({
    tenantId: s.tenantId,
    instanceId: s.instanceId,
    conversationId,
    messageId: next,
    attachmentId: next,
    dataUrl: `https://files.example.com/${next}.jpg`,
    cfg,
    base: appDb,
    deps: { makeClient: client, fetchImpl: impl, sleep: async () => {} },
  });
  const body = bodies[0];
  if (!body) throw new Error("no request reached the provider");
  return { body, out };
}

function carriesNoAttribute(body: Record<string, unknown>, rawIds: number[]) {
  const json = JSON.stringify(body);
  for (const s of [PHONE, EMAIL, NAME]) expect(json).not.toContain(s);
  for (const f of ID_FIELDS) {
    const v = f === "metadata" ? idOf("anthropic", body) : body[f];
    if (v === undefined) continue;
    // An HMAC, not a raw id of any kind: neither Chatwoot's nor the agents' own row id, which is a
    // number too. 32 bytes in base64url is 43 characters.
    expect(String(v)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const raw of rawIds) expect(String(v)).not.toBe(String(raw));
  }
}

describe.skipIf(!dbUp)("the end-user id on a vision call", () => {
  let a: Awaited<ReturnType<typeof seedTenant>>;

  beforeAll(async () => {
    a = await seedTenant("a");
    await seedConversation(a, 9101, 41);
    await seedConversation(a, 9102, 41);
    await seedConversation(a, 9103, 42);
    await seedConversation(a, 9104, null);
    await seedConversation(a, 9105, null);
  });

  afterAll(async () => {
    for (const id of tenants) {
      for (const table of [
        "conversations",
        "contacts",
        "agents",
        "vault_entries",
        "chatwoot_instances",
      ])
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${id}`,
        );
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${id}`);
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  for (const provider of ["anthropic", "openai", "openrouter"]) {
    test(`${provider}: one id per contact across conversations, in its own field only`, async () => {
      const first = await readAs(a, provider, 9101);
      const second = await readAs(a, provider, 9102);
      const other = await readAs(a, provider, 9103);
      const id = idOf(provider, first.body);
      expect(typeof id).toBe("string");
      expect((id as string).length).toBeGreaterThan(0);
      expect(idOf(provider, second.body)).toBe(id);
      expect(idOf(provider, other.body)).not.toBe(id);
      for (const r of [first, second, other]) {
        for (const f of ID_FIELDS) {
          const own =
            (provider === "anthropic" && f === "metadata") ||
            (provider === "openai" && f === "safety_identifier") ||
            (provider === "openrouter" && f === "user");
          if (!own) expect(r.body[f]).toBeUndefined();
        }
        carriesNoAttribute(r.body, [41, 42]);
        expect(r.out?.text).toBe("ok");
      }
    });

    test(`${provider}: a conversation with no known contact gets its own stable id`, async () => {
      const x1 = await readAs(a, provider, 9104);
      const x2 = await readAs(a, provider, 9104);
      const y = await readAs(a, provider, 9105);
      const known = await readAs(a, provider, 9101);
      const id = idOf(provider, x1.body);
      expect(typeof id).toBe("string");
      expect(idOf(provider, x2.body)).toBe(id);
      expect(idOf(provider, y.body)).not.toBe(id);
      expect(idOf(provider, known.body)).not.toBe(id);
      carriesNoAttribute(x1.body, [9104]);
    });
  }

  for (const provider of ["openai-compatible", "gemini"]) {
    test(`${provider}: no id field is sent, and the file is read`, async () => {
      const r = await readAs(a, provider, 9101);
      expect(r.body.safety_identifier).toBeUndefined();
      expect(r.body.user).toBeUndefined();
      expect(r.body.metadata).toBeUndefined();
      expect(r.out?.text).toBe("ok");
    });
  }

  // A credential's own base URL wins over the provider, so an `openai` (or `anthropic`, or
  // `openrouter`) read can post to a self-hosted server that refuses a field it does not know.
  for (const [provider, baseURL] of [
    ["openai", "https://llm.internal.example.com/v1"],
    ["anthropic", "https://proxy.internal.example.com/v1"],
    ["openrouter", "https://router.internal.example.com/api/v1"],
  ] as const) {
    test(`${provider} on an endpoint that is not the vendor's sends no id, and the file is read`, async () => {
      const strict = (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse((init?.body as string) ?? "{}");
        const has =
          body.safety_identifier !== undefined ||
          body.user !== undefined ||
          body.metadata !== undefined;
        return new Response(
          JSON.stringify(
            has ? { error: { message: "unknown field" } } : reply(provider),
          ),
          {
            status: has ? 400 : 200,
            headers: { "content-type": "application/json" },
          },
        );
      }) as unknown as typeof fetch;
      next += 1;
      const out = await extractInboundFile({
        tenantId: a.tenantId,
        instanceId: a.instanceId,
        conversationId: 9101,
        messageId: next,
        attachmentId: next,
        dataUrl: `https://files.example.com/${next}.jpg`,
        cfg: {
          enabled: true,
          provider,
          model: "m",
          credentialRef: a.keyRef,
          baseURL,
          extractionPrompt: "descreva",
          maxOutputTokens: null,
          reasoningEffort: null,
        } as unknown as VisionConfig,
        base: appDb,
        deps: { makeClient: client, fetchImpl: strict, sleep: async () => {} },
      });
      expect(out?.text).toBe("ok");
    });
  }

  test("a credential's own base URL wins over the agent's vendor default, and gets no id", async () => {
    const key = await suDb.vaultEntry.create({
      data: {
        tenantId: a.tenantId,
        name: "vision-self-hosted",
        secret: encryptJson("sk-test"),
        baseUrl: "https://llm.internal.example.com/v1",
      },
      select: { id: true },
    });
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const impl = (async (url: string | URL, init?: RequestInit) => {
      sent.push({
        url: String(url),
        body: JSON.parse((init?.body as string) ?? "{}"),
      });
      return new Response(JSON.stringify(reply("openai")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    next += 1;
    const out = await extractInboundFile({
      tenantId: a.tenantId,
      instanceId: a.instanceId,
      conversationId: 9101,
      messageId: next,
      attachmentId: next,
      dataUrl: `https://files.example.com/${next}.jpg`,
      cfg: {
        enabled: true,
        provider: "openai",
        model: "m",
        credentialRef: `vault:${key.id}`,
        baseURL: "https://api.openai.com/v1",
        extractionPrompt: "descreva",
        maxOutputTokens: null,
        reasoningEffort: null,
      } as unknown as VisionConfig,
      base: appDb,
      deps: { makeClient: client, fetchImpl: impl, sleep: async () => {} },
    });
    expect(out?.text).toBe("ok");
    expect(new URL(sent[0]?.url ?? "").host).toBe("llm.internal.example.com");
    expect(sent[0]?.body.safety_identifier).toBeUndefined();
  });

  test("a regional subdomain of the vendor's host is the vendor's API, and gets the id", async () => {
    const { bodies, impl } = capture("openai");
    next += 1;
    await extractInboundFile({
      tenantId: a.tenantId,
      instanceId: a.instanceId,
      conversationId: 9101,
      messageId: next,
      attachmentId: next,
      dataUrl: `https://files.example.com/${next}.jpg`,
      cfg: {
        enabled: true,
        provider: "openai",
        model: "m",
        credentialRef: a.keyRef,
        baseURL: "https://eu.api.openai.com/v1",
        extractionPrompt: "descreva",
        maxOutputTokens: null,
        reasoningEffort: null,
      } as unknown as VisionConfig,
      base: appDb,
      deps: { makeClient: client, fetchImpl: impl, sleep: async () => {} },
    });
    expect(bodies[0]?.safety_identifier).toBe(
      idOf("openai", (await readAs(a, "openai", 9101)).body),
    );
  });

  test("the same local contact id under another tenant or instance is another end user", async () => {
    const b = await seedTenant("b");
    await seedConversation(b, 9101, 41);
    const inst2 = await seedChatwootInstance(suDb, {
      tenantId: a.tenantId,
      accountId: 42,
      baseUrl: "https://vision-euid-a2.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    const a2 = { ...a, instanceId: inst2.id };
    await seedConversation(a2, 9101, 41);
    await seedConversation(a2, 9104, null);
    const here = idOf("openai", (await readAs(a, "openai", 9101)).body);
    const otherTenant = idOf("openai", (await readAs(b, "openai", 9101)).body);
    const otherInstance = idOf(
      "openai",
      (await readAs(a2, "openai", 9101)).body,
    );
    expect(new Set([here, otherTenant, otherInstance]).size).toBe(3);
    // Two Chatwoot accounts of one tenant both have a conversation 9104 with no known contact.
    const unknownHere = idOf("openai", (await readAs(a, "openai", 9104)).body);
    const unknownThere = idOf(
      "openai",
      (await readAs(a2, "openai", 9104)).body,
    );
    expect(unknownThere).not.toBe(unknownHere);
  });

  for (const provider of ["anthropic", "openai", "openrouter"]) {
    test(`${provider}: the playground reads under one fixed id for the workspace`, async () => {
      const agent = await suDb.agent.create({
        data: { tenantId: a.tenantId, name: "A", systemPrompt: "x" },
      });
      const vision = {
        enabled: true,
        provider,
        model: "m",
        credentialRef: a.keyRef,
      };
      const run = async () => {
        const { bodies, impl } = capture(provider);
        await extractPlaygroundFile({
          ctx: { tenantId: a.tenantId, userId: null, role: "TENANT_ADMIN" },
          agentId: agent.id,
          file: photo.buffer.slice(
            photo.byteOffset,
            photo.byteOffset + photo.byteLength,
          ) as ArrayBuffer,
          mimeType: "image/jpeg",
          settings: { vision },
          base: appDb,
          deps: { fetchImpl: impl, sleep: async () => {} },
        });
        const body = bodies[0];
        if (!body) throw new Error("no request reached the provider");
        return idOf(provider, body);
      };
      const one = await run();
      expect(typeof one).toBe("string");
      expect(await run()).toBe(one);
      await suDb.agent.delete({ where: { id: agent.id } });
    });
  }
});
