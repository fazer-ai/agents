import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { SignJWT } from "jose";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { generateApiKey } from "@/modules/api-keys/verify";
import { dbProbeFailed } from "@/tests/db-gate";
import { mockFindUnique, setupPrismaMock } from "@/tests/utils/prisma-mock";

// Google's approval questions are answered by a person signed in to the console. An API key, even an
// admin's minted under a step-up, is refused on every route that asks or answers one, and so is a
// session below TENANT_ADMIN. The control is the same session as an admin, which reaches the service.

const BunRequest = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

const suUrl = process.env.MIGRATION_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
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

setupPrismaMock();

const realVerify = { ...(await import("@/modules/api-keys/verify")) };
mock.module("@/modules/api-keys/verify", () => ({
  ...realVerify,
  verifyApiKey: (token: string) => realVerify.verifyApiKey(token, app),
}));
const realApproval = {
  ...(await import("@/modules/integrations/google-mcp/approval")),
};
const reached: string[] = [];
const spy = (name: string) =>
  mock(async () => {
    reached.push(name);
    return { status: "failed" as const, reason: "unknown" as const };
  });
mock.module("@/modules/integrations/google-mcp/approval", () => ({
  ...realApproval,
  requestGoogleApproval: spy("request"),
  answerGoogleApproval: spy("answer"),
  requestGoogleChangeApproval: spy("changes"),
  requestGoogleEventRemoval: spy("removal"),
  answerGoogleEventRemoval: spy("removal-answer"),
  dismissGoogleApprovalEvent: spy("dismiss"),
}));

const server = (await import("@/app")).default;

// The routes load the credential through the mocked base client, which knows no vault.
const mockedPrisma = (await import("@/api/lib/prisma"))
  .default as unknown as Record<string, unknown>;
mockedPrisma.vaultEntry = {
  findFirst: async () => ({
    kind: "google_oauth",
    secret: encryptJson({ clientId: "c", clientSecret: "s" }),
  }),
};

afterAll(() => {
  delete mockedPrisma.vaultEntry;
  mock.module("@/modules/api-keys/verify", () => realVerify);
  mock.module("@/modules/integrations/google-mcp/approval", () => realApproval);
});

const USER_ID = 9754n;
let role: "TENANT_ADMIN" | "AGENT" = "TENANT_ADMIN";
let tenantId = 0n;
let entryId = 0n;
let key = "";

const ROUTES: [string, string, object][] = [
  ["request", "request", { connection: "x", calendarId: "c", language: "en" }],
  ["answer", "answer", { envelope: "e", choice: "always" }],
  ["changes", "events/1/changes", { language: "en" }],
  ["removal", "events/1/removal", { language: "en" }],
  ["removal-answer", "events/1/removal/answer", { envelope: "e" }],
  ["dismiss", "events/1/dismiss", {}],
];

async function call(path: string, body: object, by: "session" | "key") {
  const cookie = await new SignJWT({
    userId: USER_ID.toString(),
    email: "op@example.com",
    role,
    tenantId: tenantId.toString(),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(config.jwtSecret));
  return server.handle(
    new BunRequest(
      `http://localhost/api/v1/vault/${entryId}/oauth/google/approval/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(by === "session"
            ? { cookie: `fazerai_auth_token=${cookie}` }
            : { authorization: `Bearer ${key}` }),
        },
        body: JSON.stringify(body),
      },
    ),
  );
}

describe.skipIf(!dbUp)("who may answer Google's approval question", () => {
  beforeAll(async () => {
    if (!su) return;
    tenantId = (
      await su.tenant.create({
        data: { name: "GAS", slug: `gas-${process.pid}` },
      })
    ).id;
    entryId = (
      await su.vaultEntry.create({
        data: {
          tenantId,
          name: "agenda",
          kind: "google_oauth",
          secret: encryptJson({ clientId: "c", clientSecret: "s" }),
        },
      })
    ).id;
    mockFindUnique.mockImplementation(() =>
      Promise.resolve({
        id: USER_ID,
        tenantId,
        email: "op@example.com",
        passwordHash: null,
        googleId: null,
        name: null,
        role,
        lastLoginAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const { token, hash, prefix } = generateApiKey();
    key = token;
    await su.apiKey.create({
      data: {
        tenantId,
        displayName: "admin",
        keyHash: hash,
        keyPrefix: prefix,
        role: "TENANT_ADMIN",
        createdByUserId: USER_ID,
        stepUpAt: new Date(),
      },
    });
  });
  afterAll(async () => {
    if (su && tenantId) {
      await su.apiKey.deleteMany({ where: { tenantId } });
      await su.tenant.delete({ where: { id: tenantId } });
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test.each(ROUTES)(
    "%s: a key and a lower role are refused, an admin session gets in",
    async (name, path, body) => {
      reached.length = 0;
      role = "TENANT_ADMIN";
      const byKey = await call(path, body, "key");
      expect(byKey.status).toBe(403);
      expect(await byKey.text()).toContain("API key");
      role = "AGENT";
      expect((await call(path, body, "session")).status).toBe(403);
      expect(reached).toEqual([]);
      role = "TENANT_ADMIN";
      await call(path, body, "session");
      expect(reached).toEqual([name]);
    },
  );
});
