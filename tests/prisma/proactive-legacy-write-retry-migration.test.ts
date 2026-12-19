import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { dbProbeFailed } from "@/tests/db-gate";

// Runs the ACTUAL migration file. A fixed action saved before the retry existed has no `retry` and
// reads back with the default, which is on: for a tool that changes data that would call a route
// again that was never asked to be idempotent. The file writes the retry off for those, and leaves
// a GET, a code tool, a gone tool and an option that already names its retry as they were.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261219120000_proactive_legacy_write_retry_off/migration.sql";

let dbUp = false;
let sql = "";
let su: Client | undefined;
let prisma: PrismaClient | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await prisma.$queryRaw`SELECT 1`;
    sql = await Bun.file(MIGRATION).text();
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const db = prisma as PrismaClient;

const OFF = { enabled: false, attempts: 3, windowSeconds: 60 };

function legacy(text: string, tool: { kind: string; id: string }) {
  return {
    index: 0,
    text,
    behavior: {
      type: "action",
      tool,
      args: {},
      handoffTeamId: null,
      labels: [],
      resolve: false,
      reply: { success: "Ok", failure: "Não", field: null },
    },
  };
}

describe.skipIf(!dbUp)(
  "migration: a legacy write action keeps one call",
  () => {
    let tenantId = 0n;
    let otherTenantId = 0n;
    let defId = 0n;
    let get = 0n;
    let post = 0n;
    let del = 0n;
    let foreignPost = 0n;
    beforeAll(async () => {
      const t = await db.tenant.create({
        data: { name: "Legacy retry", slug: `legacy-retry-${process.pid}` },
      });
      tenantId = t.id;
      const o = await db.tenant.create({
        data: { name: "Legacy other", slug: `legacy-other-${process.pid}` },
      });
      otherTenantId = o.id;
      const tool = async (tid: bigint, name: string, method: string) =>
        (
          await db.toolDefinition.create({
            data: {
              tenantId: tid,
              name,
              label: name,
              method,
              urlTemplate: "https://8.8.8.8/x",
              allowedHosts: ["8.8.8.8"],
            },
          })
        ).id;
      get = await tool(tenantId, "ler", "GET");
      post = await tool(tenantId, "agendar", "POST");
      del = await tool(tenantId, "cancelar", "delete");
      // Another tenant's POST whose id an option of this tenant could only name by mistake.
      foreignPost = await tool(otherTenantId, "outro", "POST");
      const agent = await db.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          mode: "production",
          systemPrompt: "Oi.",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        },
      });
      const options = [
        legacy("Confirmar", { kind: "http", id: String(post) }),
        legacy("Ver", { kind: "http", id: String(get) }),
        legacy("Cancelar", { kind: "http", id: String(del) }),
        legacy("Código", { kind: "code", id: "1" }),
        legacy("Sumiu", { kind: "http", id: "999999999" }),
        legacy("Outro", { kind: "http", id: String(foreignPost) }),
        {
          ...legacy("Já salvo", { kind: "http", id: String(post) }),
          behavior: {
            ...legacy("x", { kind: "http", id: String(post) }).behavior,
            retry: { enabled: true, attempts: 4, windowSeconds: 90 },
          },
        },
        { index: 7, text: "Agente", behavior: { type: "agent" } },
      ].map((op, i) => ({ ...op, index: i }));
      defId = (
        await db.proactiveMessageDefinition.create({
          data: {
            tenantId,
            agentId: agent.id,
            key: `legacy-${process.pid}`,
            name: "Lembrete",
            options,
          },
        })
      ).id;
    });
    afterAll(async () => {
      for (const tid of [tenantId, otherTenantId]) {
        for (const table of [
          "proactive_message_definitions",
          "tool_definitions",
          "agents",
        ])
          await db
            .$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id = ${tid}`)
            .catch(() => {});
        await db.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
      }
    });

    test("writes the retry off for a write tool only, keeps the order, and can run again", async () => {
      await (su as Client).query(sql);
      await (su as Client).query(sql);
      const row = await db.proactiveMessageDefinition.findUniqueOrThrow({
        where: { id: defId },
      });
      const opts = row.options as Array<{
        text: string;
        behavior: { retry?: unknown };
      }>;
      expect(opts.map((o) => o.text)).toEqual([
        "Confirmar",
        "Ver",
        "Cancelar",
        "Código",
        "Sumiu",
        "Outro",
        "Já salvo",
        "Agente",
      ]);
      const retry = Object.fromEntries(
        opts.map((o) => [o.text, o.behavior.retry ?? null]),
      );
      expect(retry).toEqual({
        Confirmar: OFF,
        Ver: null,
        Cancelar: OFF,
        Código: null,
        Sumiu: null,
        Outro: null,
        "Já salvo": { enabled: true, attempts: 4, windowSeconds: 90 },
        Agente: null,
      });
    });

    test("puts FORCE ROW LEVEL SECURITY back on both tables", async () => {
      const r = await (su as Client).query<{ relname: string; f: boolean }>(
        "SELECT relname, relforcerowsecurity AS f FROM pg_class WHERE relname IN ('proactive_message_definitions', 'tool_definitions')",
      );
      expect(r.rows.every((x) => x.f)).toBe(true);
      expect(r.rows).toHaveLength(2);
    });
  },
);
