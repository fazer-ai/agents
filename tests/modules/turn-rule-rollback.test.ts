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
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsGet, agentSettingsSet } from "@/modules/mcp/write";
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
