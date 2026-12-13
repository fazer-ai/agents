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
import type { TenantContext } from "@/lib/tenancy";
import { updateAgent } from "@/modules/agents/service";
import { isTurnRuleExcusingTool } from "@/modules/guardrails/settings";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsGet, agentSettingsSet } from "@/modules/mcp/write";
import {
  createToolDefinition,
  deleteToolDefinition,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";

// A turn review rule is stored with its list of tools (`unlessTools`) and, when it names exactly
// one, with the single `unlessTool` beside it, which is all a release that predates the list
// reads. These tests write through each door, read the stored rule as that release does, let it
// write the rule back in its own shape, and read it again on this one.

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

type Rule = Record<string, unknown>;

const ONE: Rule = {
  name: "promessa-de-transferir",
  pattern: "vou (encaminhar|transferir)",
  note: "Chame a transferência antes de prometer.",
};
const SEVERAL: Rule = {
  name: "promessa-de-agenda",
  pattern: "(marquei|remarquei|cancelei)",
  note: "Só diga que mexeu na agenda depois que a ferramenta agir.",
};

// The previous release's reader of a rule's tool: the single `unlessTool`, from its closed list of
// one name, and nothing else of the rule's tools.
const previousTool = (r: Rule) =>
  r.unlessTool === "handoff_to_human" ? "handoff_to_human" : null;

// What the previous release writes back when it saves the block: its reader's projection of each
// rule, with no `unlessTools`.
const previousSave = (r: Rule): Rule => ({
  name: r.name,
  pattern: r.pattern,
  unlessTool: previousTool(r),
  note: r.note,
});

describe.skipIf(!dbUp)("a turn review rule across a rollback", () => {
  let tenantId = 0n;
  let agentId = 0n;
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const principal = (): VerifiedToken => ({
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  });
  const stored = async () =>
    (
      (
        await (su as PrismaClient).agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        })
      ).settings as { guardrails: { turnReview: { rules: Rule[] } } }
    ).guardrails.turnReview.rules;
  const storeRaw = async (rules: Rule[]) => {
    await (su as PrismaClient).agent.update({
      where: { id: agentId },
      data: {
        settings: {
          guardrails: {
            enabled: true,
            turnReview: { enabled: true, judge: false, rules: rules as never },
          },
        },
      },
    });
  };
  const readTools = async () => {
    const r = (await agentSettingsGet(
      principal(),
      { agent_id: String(agentId) } as never,
      { base: app as PrismaClient },
    )) as { ok: boolean; data?: unknown };
    const g = (
      r.data as {
        settings: {
          guardrails: { turnReview: { rules: { unlessTools: string[] }[] } };
        };
      }
    ).settings.guardrails;
    return g.turnReview.rules.map((x) => x.unlessTools);
  };
  const mcpSave = async () => {
    const r = (await agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        dry_run: false,
        guardrails: { enabled: true },
      } as never,
      { base: app as PrismaClient },
    )) as { ok: boolean; error?: string };
    expect([r.ok, r.error]).toEqual([true, undefined]);
  };
  // A round trip through the previous release: it reads what this one stored, and its next save
  // writes the rules in its own shape.
  const rollback = async () => {
    const rules = await stored();
    const read = rules.map(previousTool);
    await storeRaw(rules.map(previousSave));
    return read;
  };

  beforeAll(async () => {
    tenantId = (
      await (su as PrismaClient).tenant.create({
        data: { name: "Tr1882", slug: `tr1882-${process.pid}` },
      })
    ).id;
    agentId = (
      await (su as PrismaClient).agent.create({
        data: { tenantId, name: "Bot", systemPrompt: "p" },
      })
    ).id;
  });
  beforeEach(async () => {
    await storeRaw([
      { ...ONE, unlessTool: "handoff_to_human" },
      { ...SEVERAL, unlessTools: ["calendar_create_event", "set_labels"] },
    ]);
  });
  afterAll(async () => {
    await su?.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await su?.$disconnect();
    await app?.$disconnect();
  });

  // The bug it catches: an unrelated guardrails save through MCP rewrote a single-tool rule as a
  // list alone, so the previous release ran it with no exception and its next save dropped the
  // exception for good.
  test("an MCP save keeps a one-tool rule's exception for the previous release, and it comes back", async () => {
    await mcpSave();
    const [one, several] = await stored();
    expect([one?.unlessTool, one?.unlessTools, several?.unlessTool]).toEqual([
      "handoff_to_human",
      ["handoff_to_human"],
      undefined,
    ]);
    expect(await rollback()).toEqual(["handoff_to_human", null]);
    expect(await readTools()).toEqual([["handoff_to_human"], []]);
    await mcpSave();
    expect(await readTools()).toEqual([["handoff_to_human"], []]);
    expect((await stored())[0]?.unlessTool).toBe("handoff_to_human");
  });

  // The bug it catches: the console sends a rule with its list alone, and stored as sent the
  // previous release would read no exception on it.
  test("a REST save of a list of one stores the single-tool form beside it", async () => {
    await updateAgent(
      ctx(),
      agentId,
      {
        settings: {
          guardrails: {
            enabled: true,
            turnReview: {
              enabled: true,
              judge: false,
              rules: [
                { ...ONE, unlessTools: ["handoff_to_human"] },
                {
                  ...SEVERAL,
                  unlessTools: ["calendar_create_event"],
                  unlessTool: "handoff_to_human",
                },
              ],
            },
          },
        },
      },
      app as PrismaClient,
    );
    const [one, several] = await stored();
    expect([
      one?.unlessTool,
      several?.unlessTool,
      several?.unlessTools,
    ]).toEqual([
      "handoff_to_human",
      "calendar_create_event",
      ["calendar_create_event"],
    ]);
    expect(await rollback()).toEqual(["handoff_to_human", null]);
    expect(await readTools()).toEqual([["handoff_to_human"], []]);
  });
});

// A rule may name the operator's own HTTP tools by ref (`http:<id>`), which no earlier release
// reads: under one, the rule fires on every match, and its next save drops the refs. So the rollback
// note in docs/deploy.md backs up every agent's rules whole and restores them after the roll forward,
// whatever became of the tools meanwhile. These run that backup and that restore as written there.
describe.skipIf(!dbUp)("an operator's tool in a rule across a rollback", () => {
  let tenantId = 0n;
  let agentId = 0n;
  const backup = `turn_rules_backup_${process.pid}`;
  const restore = `UPDATE agents a SET settings = jsonb_set(jsonb_set(jsonb_set(coalesce(a.settings, '{}'), '{guardrails}', coalesce(a.settings->'guardrails', '{}')), '{guardrails,turnReview}', coalesce(a.settings#>'{guardrails,turnReview}', '{}')), '{guardrails,turnReview,rules}', b.rules), updated_at = now() FROM ${backup} b WHERE a.id = b.id`;
  const unrestored = `SELECT b.id FROM ${backup} b JOIN agents a ON a.id = b.id WHERE a.settings#>'{guardrails,turnReview,rules}' IS DISTINCT FROM b.rules`;
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const principal = (): VerifiedToken => ({
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  });
  const stored = async () =>
    (
      (
        await (su as PrismaClient).agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        })
      ).settings as { guardrails: { turnReview: { rules: Rule[] } } }
    ).guardrails.turnReview.rules;
  const read = async () => {
    const r = (await agentSettingsGet(
      principal(),
      { agent_id: String(agentId) } as never,
      { base: app as PrismaClient },
    )) as { data?: unknown };
    return (
      r.data as {
        settings: {
          guardrails: { turnReview: { rules: { unlessTools: string[] }[] } };
        };
      }
    ).settings.guardrails.turnReview.rules.map((x) => x.unlessTools);
  };
  // The earlier release's reading and save: only the product's tools, and the single form for one.
  const previousSave = (r: Rule): Rule => {
    const tools = (Array.isArray(r.unlessTools) ? r.unlessTools : []).filter(
      isTurnRuleExcusingTool,
    );
    const { unlessTool: _one, ...rest } = r;
    return tools.length === 1
      ? { ...rest, unlessTools: tools, unlessTool: tools[0] }
      : { ...rest, unlessTools: tools };
  };
  const saveRules = (rules: Rule[], expectedUpdatedAt?: Date) =>
    updateAgent(
      ctx(),
      agentId,
      {
        settings: {
          guardrails: {
            enabled: true,
            turnReview: { enabled: true, judge: false, rules: rules as never },
          },
        },
      },
      app as PrismaClient,
      expectedUpdatedAt ? { expectedUpdatedAt } : {},
    );
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as { statusCode?: number };
    }
    throw new Error("the save was accepted");
  };

  beforeAll(async () => {
    tenantId = (
      await (su as PrismaClient).tenant.create({
        data: { name: "Tro1882", slug: `tro1882-${process.pid}` },
      })
    ).id;
    agentId = (
      await (su as PrismaClient).agent.create({
        data: { tenantId, name: "Bot", systemPrompt: "p" },
      })
    ).id;
  });
  afterAll(async () => {
    await su?.$executeRawUnsafe(`DROP TABLE IF EXISTS ${backup}`);
    await su?.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("the rules come back whole, with a tool switched off, one deleted, and one beside a product tool", async () => {
    const base = app as PrismaClient;
    const tool = (name: string) =>
      createToolDefinition(
        ctx(),
        {
          name,
          label: name,
          method: "POST",
          urlTemplate: "https://8.8.8.8/x",
          allowedHosts: ["8.8.8.8"],
          actedWhen: { path: "id" },
        },
        base,
      );
    const off = await tool("registra_pedido");
    const gone = await tool("cancela_pedido");
    const mixed = await tool("agenda_visita");
    await saveRules([
      { ...ONE, unlessTools: ["registra_pedido"] },
      { ...SEVERAL, unlessTools: ["cancela_pedido"] },
      {
        ...SEVERAL,
        name: "misto",
        unlessTools: ["handoff_to_human", "agenda_visita"],
      },
    ]);
    await updateToolDefinition(
      ctx(),
      BigInt(off.id),
      { actedWhen: null },
      base,
    );
    await deleteToolDefinition(ctx(), BigInt(gone.id), base);
    const before = await stored();
    const refs = [
      [`http:${off.id}`],
      [`http:${gone.id}`],
      ["handoff_to_human", `http:${mixed.id}`],
    ];
    expect(await read()).toEqual(refs);

    // Before rolling back: the backup, as docs/deploy.md writes it, here for this account only.
    await su?.$executeRawUnsafe(
      `CREATE TABLE ${backup} AS SELECT id, settings->'guardrails'->'turnReview'->'rules' AS rules FROM agents WHERE settings->'guardrails'->'turnReview' ? 'rules' AND tenant_id = ${tenantId}`,
    );
    // The earlier release saves the guardrails: the refs are gone, and an editor opens on that.
    await (su as PrismaClient).agent.update({
      where: { id: agentId },
      data: {
        settings: {
          guardrails: {
            enabled: true,
            turnReview: {
              enabled: true,
              judge: false,
              rules: before.map(previousSave) as never,
            },
          },
        },
      },
    });
    expect(await read()).toEqual([[], [], ["handoff_to_human"]]);
    const openedAt = (
      await (su as PrismaClient).agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { updatedAt: true },
      })
    ).updatedAt;

    // After the roll forward: the restore, as docs/deploy.md writes it.
    await su?.$executeRawUnsafe(restore);
    expect(await stored()).toEqual(before);
    // An editor opened before the restore holds the rules without the refs: its next save is refused,
    // not written over the restored rules.
    const stale = await refusal(saveRules(before.map(previousSave), openedAt));
    expect([stale.statusCode, await read()]).toEqual([409, refs]);
    expect(await read()).toEqual(refs);
    // The restored rules save again untouched through both doors, the switched off and deleted tools
    // included.
    await saveRules(before);
    const mcp = (await agentSettingsSet(
      principal(),
      {
        agent_id: String(agentId),
        dry_run: false,
        guardrails: { enabled: true },
      } as never,
      { base },
    )) as { ok: boolean; error?: string };
    expect([mcp.ok, mcp.error, await read()]).toEqual([true, undefined, refs]);
    // A save under the earlier release that left no guardrails block at all: the restore puts the
    // block back, and the check the note runs before dropping the copy finds nothing missing.
    await (su as PrismaClient).agent.update({
      where: { id: agentId },
      data: { settings: { observability: { logToolValues: true } } },
    });
    const missing = await su?.$queryRawUnsafe<unknown[]>(unrestored);
    await su?.$executeRawUnsafe(restore);
    expect([
      missing?.length,
      (await stored()).map((r) => r.unlessTools),
      (await su?.$queryRawUnsafe<unknown[]>(unrestored))?.length,
    ]).toEqual([1, before.map((r) => r.unlessTools), 0]);
  });
});
