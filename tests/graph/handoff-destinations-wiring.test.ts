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
import { type AgentConfig, buildToolset } from "@/graph/prepare";
import { buildNativeTools } from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CONTACT_AUTH_DEFAULTS } from "@/modules/contact-auth/settings";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";
import type { FlowContext } from "@/modules/flowlog/service";
import { readHandoffConfig } from "@/modules/handoff/settings";
import { __resetHandoffTargetsCache } from "@/modules/handoff/targets";
import { SEND_IMAGE_DEFAULTS } from "@/modules/images/settings";
import { KANBAN_DEFAULTS } from "@/modules/kanban/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";

// The turn prep with a saved closed list: what it hands the handoff tool in the list's own account
// and in another, and the flow line a call off the list leaves.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let app: PrismaClient | undefined;
let su: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}

const calls: Array<[string, unknown[]]> = [];
// The members of the conversation's inbox, as Chatwoot answers them.
let members: Array<{ id: number; name: string }> = [];
const rec =
  (name: string) =>
  async (...args: unknown[]) => {
    calls.push([name, args]);
    if (name === "listTeams") return [{ id: 13, name: "Billing" }];
    return name === "listInboxMembers" ? members : [];
  };
const client = {
  sendPrivateNote: rec("sendPrivateNote"),
  toggleStatus: rec("toggleStatus"),
  assignToAgent: rec("assignToAgent"),
  assignTeam: rec("assignTeam"),
  listInboxMembers: rec("listInboxMembers"),
  listTeams: rec("listTeams"),
} as unknown as ChatwootClient;

function config(
  targetInstanceId: number | null,
  opts: { logToolValues?: boolean; withAgent?: boolean } = {},
): AgentConfig {
  return {
    agentId: 1n,
    contactDbId: null,
    conversationDbId: null,
    chatwootInboxId: 4,
    contactVoiceReply: null,
    dataTableSelections: [],
    documentSelections: [],
    handoffConfig: readHandoffConfig({
      handoff: {
        mode: "agent_choice",
        destinationsInstanceId: targetInstanceId,
        destinations: [
          { kind: "team", id: 11, name: "Sales", isDefault: true },
          { kind: "team", id: 12, name: "Support", description: "defects" },
          ...(opts.withAgent ? [{ kind: "agent", id: 7, name: "Ana" }] : []),
        ],
      },
    }),
    kanbanConfig: KANBAN_DEFAULTS,
    logToolValues: opts.logToolValues ?? false,
    contactAuth: CONTACT_AUTH_DEFAULTS,
    sendImageConfig: SEND_IMAGE_DEFAULTS,
    crossInboxCaseConfig: CROSS_INBOX_CASE_DEFAULTS,
    chatwootContactId: null,
    httpToolContext: {},
    codeToolDefs: [],
    httpToolDefs: [],
    integrationSelections: [],
    mcpSelections: [],
    nativeToolsAllow: ["handoff_to_human"],
    ragConfig: undefined,
    timezone: "America/Sao_Paulo",
    toolGuidance: {},
    toolPreconditions: {},
    transferWithSummary: true,
  } as unknown as AgentConfig;
}

describe.skipIf(!dbUp)("the closed handoff list in the turn prep", () => {
  let tenantId = 0n;
  let instanceId = 0n;
  beforeAll(async () => {
    const suDb = su as PrismaClient;
    tenantId = (
      await suDb.tenant.create({
        data: {
          name: "Destinos",
          slug: `handoff-destinations-${process.pid}`,
        },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        baseUrl: "https://203.0.113.43",
        accountId: 2001,
      })
    ).id;
  });
  afterAll(async () => {
    await su?.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    await su?.$disconnect();
    await app?.$disconnect();
  });
  beforeEach(() => {
    __resetHandoffTargetsCache();
    calls.length = 0;
    members = [];
  });

  async function handoffTool(
    targetInstanceId: number | null,
    flow?: FlowContext,
    opts: { logToolValues?: boolean; withAgent?: boolean } = {},
  ) {
    const tools = await buildToolset(
      config(targetInstanceId, opts),
      {
        tenantId,
        instanceId,
        base: app as PrismaClient,
        client,
        conversationId: 51,
        threadId: `t-2001-${targetInstanceId}-${process.pid}-${crypto.randomUUID()}`,
      },
      { buildNativeTools, ...(flow ? { flow } : {}) },
    );
    const tool = tools.find((t) => t.name === "handoff_to_human");
    if (!tool) throw new Error("handoff_to_human not built");
    return tool;
  }

  test("an agent on the list is offered only as a member of the conversation's inbox", async () => {
    const away = await handoffTool(Number(instanceId), undefined, {
      withAgent: true,
    });
    expect(away.description).not.toContain('name="Ana"');
    expect(away.description).toContain('name="Sales"');
    members = [{ id: 7, name: "Ana" }];
    __resetHandoffTargetsCache();
    const here = await handoffTool(Number(instanceId), undefined, {
      withAgent: true,
    });
    expect(here.description).toContain('name="Ana"');
  });

  test("in the list's own account the list is the offer, and Chatwoot is not read for it", async () => {
    const tool = await handoffTool(Number(instanceId));
    expect(tool.description).toContain("<handoff_destinations>");
    expect(tool.description).not.toContain("Billing");
    expect(calls.map(([n]) => n)).not.toContain("listInboxMembers");
    expect(calls.map(([n]) => n)).not.toContain("listTeams");
  });

  test("in another account the live list is offered, and nothing of the list is", async () => {
    const tool = await handoffTool(Number(instanceId) + 1000);
    expect(tool.description).toContain("<team>Billing</team>");
    expect(tool.description).not.toContain("Sales");
    expect(tool.description).not.toContain("Support");
    await tool.invoke({ customerMessage: "" });
    expect(calls.filter(([n]) => n.startsWith("assign"))).toEqual([]);
  });

  async function destinationLine(logToolValues: boolean) {
    const flow: FlowContext = {
      tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      base: app as PrismaClient,
      fullDetailRetentionDays: 7,
    };
    const tool = await handoffTool(Number(instanceId), flow, { logToolValues });
    await tool.invoke({ customerMessage: "", assignTo: "Billing" });
    expect(calls.filter(([n]) => n.startsWith("assign"))).toEqual([
      ["assignTeam", [51, 11]],
    ]);
    const rows = (await flowLogRows(su as PrismaClient, {
      orderBy: { id: "asc" },
      where: { tenantId, turnId: flow.turnId, stage: "tool" },
      select: { status: true, detail: true },
    })) as Array<{ status: string; detail: Record<string, unknown> }>;
    return rows.map((r) => r.detail).filter((d) => d.phase === "destination");
  }

  test("a name off the list leaves a tool line with where it went, and no value of the call", async () => {
    expect(await destinationLine(false)).toEqual([
      {
        tool: "handoff_to_human",
        phase: "destination",
        outcome: "fallback",
        destination: { kind: "team", id: 11 },
      },
    ]);
  });

  test("where the agent logs tool values, the line carries the name asked and the destination's", async () => {
    expect(await destinationLine(true)).toEqual([
      {
        tool: "handoff_to_human",
        phase: "destination",
        asked: "Billing",
        outcome: "fallback",
        destination: { kind: "team", id: 11, name: "Sales" },
      },
    ]);
  });
});
