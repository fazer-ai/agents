import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import { createVaultEntry, updateVaultEntry } from "@/modules/vault/service";
import { dbProbeFailed } from "@/tests/db-gate";

// A value with an unpaired UTF-16 surrogate has no single spelling on the wire: `fetch` sends U+FFFD
// in its place, `encodeURIComponent` throws, and the response scrub matches the stored code units, so
// the provider's echo of what was SENT comes back unredacted. The vault refuses such a value when it
// is saved, on every shape a value takes.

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

const appDb = app as PrismaClient;
const suDb = su as PrismaClient;
let tenantId = 0n;

const LONE_HIGH = "abc123TOKEN\uD800xyz";

const refusal = async (run: () => Promise<unknown>): Promise<AppError> => {
  try {
    await run();
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("expected the write to be refused, and it was not");
};

describe.skipIf(!dbUp)("vault: a value that is not well-formed UTF-16", () => {
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });

  beforeAll(async () => {
    if (!su) return;
    const t = await su.tenant.create({
      data: { name: "VaultWellFormed", slug: `vaultwf-${process.pid}` },
    });
    tenantId = t.id;
  });

  afterAll(async () => {
    if (su && tenantId) {
      await su.$executeRawUnsafe(
        `DELETE FROM vault_entries WHERE tenant_id = ${tenantId}`,
      );
      await su.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    }
  });

  const rowsNamed = (name: string) =>
    suDb.vaultEntry.count({ where: { tenantId, name } });

  test("a single value is refused, and nothing is stored", async () => {
    const e = await refusal(() =>
      createVaultEntry(
        ctx(),
        { name: "wf-single", value: LONE_HIGH, kind: "generic" },
        undefined,
        undefined,
        appDb,
      ),
    );
    expect(e.statusCode).toBe(400);
    expect(e.translationKey).toBe("errors.vaultSecretIllFormed");
    expect(await rowsNamed("wf-single")).toBe(0);
  });

  test("a declared field is refused by its name", async () => {
    const e = await refusal(() =>
      createVaultEntry(
        ctx(),
        {
          name: "wf-declared",
          value: { publicKey: "pk-123", secretKey: "\uDC00sk-456" },
          kind: "langfuse",
          baseUrl: "https://cloud.langfuse.com",
        },
        undefined,
        undefined,
        appDb,
      ),
    );
    expect(e.translationKey).toBe("errors.vaultFieldIllFormed");
    expect(e.translationParams).toEqual({ field: "secretKey" });
    expect(e.message).toContain("secretKey");
    expect(e.field).toBe("secretKey");
    expect(await rowsNamed("wf-declared")).toBe(0);
  });

  test("an operator field is refused by its name, at value.<field>", async () => {
    const e = await refusal(() =>
      createVaultEntry(
        ctx(),
        {
          name: "wf-multi",
          value: { client_id: "client-0001", api_key: LONE_HIGH },
          kind: "multi_field",
        },
        undefined,
        undefined,
        appDb,
      ),
    );
    expect(e.translationKey).toBe("errors.vaultFieldIllFormed");
    expect(e.translationParams).toEqual({ field: "api_key" });
    expect(e.field).toBe("value.api_key");
    expect(await rowsNamed("wf-multi")).toBe(0);
  });

  test("an update is refused and the stored secret is untouched", async () => {
    const { id } = await createVaultEntry(
      ctx(),
      {
        name: "wf-update",
        value: { api_key: "first-value-1" },
        kind: "multi_field",
      },
      undefined,
      undefined,
      appDb,
    );
    const before = await suDb.vaultEntry.findUnique({
      where: { id },
      select: { secret: true },
    });
    const e = await refusal(() =>
      updateVaultEntry(
        ctx(),
        id,
        { value: { api_key: "second\uDBFFvalue" } },
        appDb,
      ),
    );
    expect(e.translationKey).toBe("errors.vaultFieldIllFormed");
    const after = await suDb.vaultEntry.findUnique({
      where: { id },
      select: { secret: true },
    });
    expect(after?.secret).toBe(before?.secret);
  });

  test("a well-formed value outside ASCII is stored as typed", async () => {
    const value = { api_key: "ação-🔑-token" };
    const { id } = await createVaultEntry(
      ctx(),
      { name: "wf-astral", value, kind: "multi_field" },
      undefined,
      undefined,
      appDb,
    );
    const row = await suDb.vaultEntry.findUnique({
      where: { id },
      select: { secret: true, status: true },
    });
    if (!row) throw new Error("created row not found");
    expect(row.status).toBe("active");
    expect(decryptJson(row.secret)).toEqual(value);
  });
});
