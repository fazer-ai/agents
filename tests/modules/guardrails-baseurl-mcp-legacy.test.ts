import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

// A guardrails base URL stored before the http(s) check, padded and without a scheme, is tolerated
// while a write leaves it as it is. Through MCP the merged block is re-read by its reader, which
// trims the URL: the check then saw a changed, invalid value and refused a patch that never named it.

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

const LEGACY = " llama:8080 ";

describe.skipIf(!dbUp)(
  "a legacy guardrails base URL through agent_settings_set",
  () => {
    let tenantId = 0n;
    let agentId = 0n;
    const principal = (): VerifiedToken => ({
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    });
    const set = async (
      dryRun: boolean,
      guardrails: Record<string, unknown>,
    ) => {
      const r = (await agentSettingsSet(
        principal(),
        { agent_id: String(agentId), dry_run: dryRun, guardrails } as never,
        { base: app as PrismaClient },
      )) as { ok: boolean; error?: string };
      return r.ok ? "ok" : String(r.error).split(", got")[0];
    };
    const storedUrl = async () =>
      (
        (
          await (su as PrismaClient).agent.findUniqueOrThrow({
            where: { id: agentId },
            select: { settings: true },
          })
        ).settings as { guardrails?: { baseURL?: unknown } }
      ).guardrails?.baseURL;

    beforeAll(async () => {
      tenantId = (
        await (su as PrismaClient).tenant.create({
          data: { name: "Gr1870", slug: `gr1870-${process.pid}` },
        })
      ).id;
      agentId = (
        await (su as PrismaClient).agent.create({
          data: {
            tenantId,
            name: "Bot",
            systemPrompt: "p",
            settings: {
              guardrails: {
                enabled: true,
                provider: "openai-compatible",
                model: "gr-judge",
                baseURL: LEGACY,
              },
            },
          },
        })
      ).id;
    });
    afterAll(async () => {
      await su?.tenant.delete({ where: { id: tenantId } }).catch(() => {});
      await su?.$disconnect();
      await app?.$disconnect();
    });

    // The bug it catches: a patch that only switches the guardrails off, refused over a URL it
    // never named, in the preview and in the apply.
    test("a patch that does not name it previews, applies, and keeps the value as stored", async () => {
      const preview = await set(true, { enabled: false });
      const applied = await set(false, { enabled: false });
      expect([preview, applied, await storedUrl()]).toEqual([
        "ok",
        "ok",
        LEGACY,
      ]);
    });

    test("the same value sent back is tolerated, a new invalid one is refused", async () => {
      expect([
        await set(true, { baseURL: LEGACY }),
        await set(true, { baseURL: "llama:9090" }),
      ]).toEqual(["ok", "settings.guardrails.baseURL expects an http(s) URL"]);
    });
  },
);
