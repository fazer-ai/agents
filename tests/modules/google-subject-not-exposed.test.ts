import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import { exportAgent } from "@/modules/agents/transfer";
import { projectStatus } from "@/modules/vault/google-oauth";
import { dbProbeFailed } from "@/tests/db-gate";

// THE GOOGLE ACCOUNT'S `sub` STAYS ON THE SERVER. The consent keeps the id_token's `sub` on the vault
// credential so the Calendar records can match the account through an email rename. It is an
// account identifier, not something an operator needs to see or carry: the connection status shows
// the email, and an agent export names its credentials and never their content. With a `sub` and
// without one, neither surface hands it out.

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

const SUB = "108265001234567890123";
const connected = {
  clientId: "cid",
  clientSecret: "cs",
  accessToken: "at",
  refreshToken: "rt",
  expiresAt: 1_700_000_000_000,
  scopes: ["openid", "email"],
  email: "clinica@example.com",
};

describe("the connection status", () => {
  test("never carries the account's sub, with one on the credential or without", () => {
    const withSub = projectStatus({ ...connected, sub: SUB });
    const withoutSub = projectStatus(connected);
    expect({
      withSub: [JSON.stringify(withSub).includes(SUB), "sub" in withSub],
      withoutSub: "sub" in withoutSub,
      email: withSub.email,
    }).toEqual({
      withSub: [false, false],
      withoutSub: false,
      email: "clinica@example.com",
    });
  });
});

describe.skipIf(!dbUp)("an agent export", () => {
  let tenantId = 0n;
  let agentId = 0n;
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });

  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "SubExp", slug: `sub-exp-${process.pid}` },
      })
    ).id;
    const entry = async (name: string, secret: unknown) =>
      (
        await suDb.vaultEntry.create({
          data: {
            tenantId,
            name,
            kind: "google_oauth",
            secret: encryptJson(secret),
          },
          select: { id: true },
        })
      ).id;
    const withSub = await entry("Google com sub", { ...connected, sub: SUB });
    const withoutSub = await entry("Google sem sub", connected);
    agentId = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Agenda",
          systemPrompt: "Agende.",
          modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        },
      })
    ).id;
    for (const [name, id] of [
      ["Agenda A", withSub],
      ["Agenda B", withoutSub],
    ] as const) {
      const inst = await suDb.integrationInstance.create({
        data: {
          tenantId,
          catalogType: "GOOGLE_CALENDAR_MCP",
          name,
          config: { calendarIds: ["primary"] },
          credentialRef: `vault:${id}`,
        },
      });
      await suDb.agentToolSelection.create({
        data: {
          agentId,
          tenantId,
          source: "INTEGRATION",
          integrationInstanceId: inst.id,
          knowledgeBaseIds: [],
          enabledTools: ["calendar_list_events"],
        },
      });
    }
  });

  afterAll(async () => {
    if (tenantId) await suDb.tenant.delete({ where: { id: tenantId } });
  });

  test("names the Google credentials and carries neither the sub nor any other content of them", async () => {
    const payload = JSON.stringify(
      await exportAgent(ctx(), agentId, appDb, { includeComponents: true }),
    );
    expect({
      sub: payload.includes(SUB),
      subKey: payload.includes('"sub"'),
      email: payload.includes("clinica@example.com"),
      token: payload.includes('"rt"'),
      named: ["Google com sub", "Google sem sub"].every((n) =>
        payload.includes(n),
      ),
    }).toEqual({
      sub: false,
      subKey: false,
      email: false,
      token: false,
      named: true,
    });
  });
});
