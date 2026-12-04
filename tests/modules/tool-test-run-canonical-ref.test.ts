import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { runToolTest } from "@/modules/tool-definitions/test-run";
import { createVaultEntry } from "@/modules/vault/service";
import { dbProbeFailed } from "@/tests/db-gate";

// The editor's test run of a definition whose credentialRef carries leading zeros. The save accepts
// that spelling and stores the canonical one, so the run must read the credential's metadata and
// resolve its value through the canonical reference too: otherwise a typed credential is not
// injected and a relative URL has no base, which is not what the saved tool would do.

const PUBLIC = "8.8.8.8";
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

interface Sent {
  url: string;
  headers: Record<string, string>;
}

function recorder(sent: Sent[]) {
  return (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: Object.fromEntries(
        Object.entries(init.headers as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      ),
    });
    return new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const padded = (ref: string) => ref.replace("vault:", "vault:00");

describe.skipIf(!dbUp)(
  "runToolTest reads the credential by its canonical reference",
  () => {
    const appDb = app as PrismaClient;
    let tenantId = 0n;
    let headerRef = "";
    let bearerRef = "";
    let multiRef = "";
    const ctx = () => ({
      tenantId,
      userId: null,
      role: "TENANT_ADMIN" as const,
    });

    beforeAll(async () => {
      if (!su) return;
      const t = await su.tenant.create({
        data: { name: "CanonicalRef", slug: `canonical-ref-${process.pid}` },
      });
      tenantId = t.id;
      headerRef = (
        await createVaultEntry(
          ctx(),
          {
            name: "hdr",
            value: "k-hdr",
            kind: "header",
            paramName: "X-Api-Key",
          },
          undefined,
          undefined,
          appDb,
        )
      ).ref;
      bearerRef = (
        await createVaultEntry(
          ctx(),
          {
            name: "bearer",
            value: "k-bearer",
            kind: "bearer_token",
            baseUrl: `https://${PUBLIC}/base`,
          },
          undefined,
          undefined,
          appDb,
        )
      ).ref;
      multiRef = (
        await createVaultEntry(
          ctx(),
          { name: "multi", value: { t: "t-value-long" }, kind: "multi_field" },
          undefined,
          undefined,
          appDb,
        )
      ).ref;
    });

    afterAll(async () => {
      if (su && tenantId) {
        await su.$executeRawUnsafe(
          `DELETE FROM vault_entries WHERE tenant_id = ${tenantId}`,
        );
        await su.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${tenantId}`,
        );
      }
    });

    test("a typed header credential is injected as it is for the canonical spelling", async () => {
      const sent: Sent[] = [];
      const resolved: string[] = [];
      for (const ref of [padded(headerRef), headerRef]) {
        const r = await runToolTest(
          ctx(),
          {
            definition: {
              method: "GET",
              urlTemplate: `https://${PUBLIC}/v1/thing`,
              allowedHosts: [PUBLIC],
              credentialRef: ref,
            },
          },
          appDb,
          {
            fetchImpl: recorder(sent),
            resolveCredentialImpl: async (got) => {
              resolved.push(got);
              return "k-hdr";
            },
          },
        );
        expect(r.status).toBe(200);
      }
      expect(sent.map((s) => s.headers["x-api-key"])).toEqual([
        "k-hdr",
        "k-hdr",
      ]);
      expect(resolved).toEqual([headerRef, headerRef]);
    });

    test("a relative URL resolves against the base URL of a credential named with leading zeros", async () => {
      const sent: Sent[] = [];
      const r = await runToolTest(
        ctx(),
        {
          definition: {
            method: "GET",
            urlTemplate: "/eco",
            allowedHosts: [PUBLIC],
            credentialRef: padded(bearerRef),
          },
        },
        appDb,
        { fetchImpl: recorder(sent) },
      );
      expect(r.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe(`https://${PUBLIC}/base/eco`);
      expect(sent[0]?.headers.authorization).toBe("Bearer k-bearer");
    });

    test("a multi_field credential's fields are read through the canonical reference", async () => {
      const sent: Sent[] = [];
      const resolved: string[] = [];
      await runToolTest(
        ctx(),
        {
          definition: {
            method: "GET",
            urlTemplate: `https://${PUBLIC}/v1/thing`,
            allowedHosts: [PUBLIC],
            headers: { "X-T": "{{secret.t}}" },
            credentialRef: padded(multiRef),
          },
        },
        appDb,
        {
          fetchImpl: recorder(sent),
          resolveCredentialFieldsImpl: async (got) => {
            resolved.push(got);
            return { t: "t-value-long" };
          },
        },
      );
      expect(resolved).toEqual([multiRef]);
      expect(sent[0]?.headers["x-t"]).toBe("t-value-long");
    });

    test("a spelling the save refuses is refused before anything goes out", async () => {
      const sent: Sent[] = [];
      const id = headerRef.slice("vault:".length);
      for (const ref of [`vault: ${id}`, `vault:+${id}`, `vault:-${id}`]) {
        await expect(
          runToolTest(
            ctx(),
            {
              definition: {
                method: "GET",
                urlTemplate: `https://${PUBLIC}/v1/thing`,
                allowedHosts: [PUBLIC],
                credentialRef: ref,
              },
            },
            appDb,
            { fetchImpl: recorder(sent) },
          ),
        ).rejects.toMatchObject({ statusCode: 400 });
      }
      expect(sent).toHaveLength(0);
    });
  },
);
