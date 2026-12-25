import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { type AgentConfig, buildToolset } from "@/graph/prepare";
import { loadToolSelections } from "@/graph/tools/assemble";
import {
  customToolFor,
  grantedToolNames,
  loadToolIdentities,
  toolNameOwners,
} from "@/graph/tools/name-owners";
import { buildNativeTools } from "@/graph/tools/native";
import { normalizeToolName } from "@/graph/tools/toolName";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { updateCodeTool } from "@/modules/code-tools/service";
import { CONTACT_AUTH_DEFAULTS } from "@/modules/contact-auth/settings";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";
import { HANDOFF_DEFAULTS } from "@/modules/handoff/settings";
import { SEND_IMAGE_DEFAULTS } from "@/modules/images/settings";
import { KANBAN_DEFAULTS } from "@/modules/kanban/settings";
import {
  mocksUnderCurrentNames,
  renamedMockTargets,
} from "@/modules/tool-definitions/rename";
import { updateToolDefinition } from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";

// WHO ANSWERS TO A NAME is asked in three places: the assembly binds it to a tool, a rename decides
// which agents' references follow the tool renamed, and the playground decides which tool a saved
// mock stands in for. One table of cases, each asked of all three: the assembly's winner is the
// owner `toolNameOwners` names, a guard follows the renamed HTTP tool exactly when that tool was
// the name's owner (or nothing answers to the name and the row is the one the agent grants), and a
// mock under the old name follows it in the same cases.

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

const NATIVE = "set_conversation_priority";
const RENAMED = "renomeada";
let tenantId = 0n;
const ctx = (): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

type Source = "native" | "http" | "code" | "toolpack" | "mcp" | null;

async function httpRow(name: string, enabled = true): Promise<bigint> {
  const r = await suDb.toolDefinition.create({
    data: {
      tenantId,
      name,
      label: name,
      description: "row:http",
      method: "POST",
      urlTemplate: "https://api.example.com/x",
      allowedHosts: ["api.example.com"],
      enabled,
    },
  });
  return r.id;
}

interface Case {
  name: string;
  // The name the case is about, and the agent's grants around the HTTP row under it.
  tool: string;
  setup: (agentId: bigint, http: bigint) => Promise<void>;
  httpEnabled: boolean;
  winner: Source;
  // Whether the renamed HTTP row's guard and mock follow it.
  follows: boolean;
  // When the mock stays where the guard follows: the old name still answers to another tool, which
  // a mock under it stands in for.
  mockFollows?: boolean;
  // More of the same PATCH as the rename: who owns the old name is asked of the row as it was.
  patch?: Record<string, unknown>;
}

const grantRow = (agentId: bigint, data: Record<string, unknown>) =>
  suDb.agentToolSelection.create({
    data: {
      tenantId,
      agentId,
      knowledgeBaseIds: [],
      enabledTools: [],
      ...data,
    } as never,
  });

const calendar = async (agentId: bigint, enabled: boolean) => {
  const inst = await suDb.integrationInstance.create({
    data: { tenantId, catalogType: "GOOGLE_CALENDAR", name: "Agenda", enabled },
  });
  await grantRow(agentId, {
    source: "INTEGRATION",
    integrationInstanceId: inst.id,
    enabledTools: ["calendar_create_event"],
  });
};

const CASES: Case[] = [
  {
    name: "an HTTP tool beside an enabled toolpack under one name: the HTTP tool",
    tool: "calendar_create_event",
    httpEnabled: true,
    setup: (a) => calendar(a, true),
    winner: "http",
    follows: true,
    mockFollows: false,
  },
  {
    name: "a disabled HTTP tool beside a toolpack: the toolpack",
    tool: "calendar_create_event",
    httpEnabled: false,
    setup: (a) => calendar(a, true),
    winner: "toolpack",
    follows: false,
  },
  {
    name: "a disabled HTTP tool beside a toolpack, enabled and renamed in one call: the toolpack's",
    tool: "calendar_create_event",
    httpEnabled: false,
    setup: (a) => calendar(a, true),
    winner: "toolpack",
    follows: false,
    patch: { enabled: true },
  },
  {
    name: "a disabled toolpack beside an HTTP tool: the HTTP tool",
    tool: "calendar_create_event",
    httpEnabled: true,
    setup: (a) => calendar(a, false),
    winner: "http",
    follows: true,
  },
  {
    // An MCP tool is always `mcp__<server>__<tool>`, a name no custom tool can take (normalizing
    // collapses the double underscore), so the HTTP tool shares the server's bare tool name.
    name: "an MCP server switched off beside an HTTP tool named as its tool: the HTTP tool",
    tool: "search",
    httpEnabled: true,
    setup: async (a) => {
      const conn = await suDb.mcpServerConnection.create({
        data: {
          tenantId,
          name: "Agenda",
          transport: "streamable_http",
          url: "https://mcp.example.com",
          enabled: false,
        } as never,
      });
      await grantRow(a, {
        source: "MCP",
        mcpServerConnectionId: conn.id,
        enabledTools: ["search"],
      });
    },
    winner: "http",
    follows: true,
  },
  {
    name: "an HTTP tool under a native name: the native",
    tool: NATIVE,
    httpEnabled: true,
    setup: async () => {},
    winner: "native",
    follows: false,
  },
  {
    name: "a disabled HTTP tool beside an enabled code tool: the code tool",
    tool: "consultar",
    httpEnabled: false,
    setup: async (a) => {
      const code = await suDb.codeToolDefinition.create({
        data: {
          tenantId,
          name: "consultar",
          label: "consultar",
          description: "row:code",
          code: "return 1;",
        },
      });
      await grantRow(a, { source: "CODE", codeToolDefinitionId: code.id });
    },
    winner: "code",
    follows: false,
  },
  {
    name: "a disabled HTTP tool alone: nothing now, and the references are the row's",
    tool: "consultar",
    httpEnabled: false,
    setup: async () => {},
    winner: null,
    follows: true,
  },
];

function sourceOf(t: StructuredToolInterface | undefined): Source {
  if (!t) return null;
  if (t.description.includes("row:http")) return "http";
  if (t.description.includes("row:code")) return "code";
  const meta = (t as { metadata?: Record<string, unknown> }).metadata;
  if (meta?.integrationInstanceId) return "toolpack";
  if (t.name.startsWith("mcp__")) return "mcp";
  return "native";
}

// The agent's toolset as a turn builds it.
async function assembled(agentId: bigint): Promise<StructuredToolInterface[]> {
  const sel = await runScopedOn(appDb, ctx(), (db) =>
    loadToolSelections(db, agentId),
  );
  const cfg = {
    agentId,
    contactDbId: null,
    conversationDbId: null,
    contactVoiceReply: null,
    handoffConfig: HANDOFF_DEFAULTS,
    kanbanConfig: KANBAN_DEFAULTS,
    contactAuth: CONTACT_AUTH_DEFAULTS,
    sendImageConfig: SEND_IMAGE_DEFAULTS,
    crossInboxCaseConfig: CROSS_INBOX_CASE_DEFAULTS,
    chatwootContactId: null,
    httpToolContext: {},
    timezone: "America/Sao_Paulo",
    toolGuidance: {},
    toolPreconditions: {},
    transferWithSummary: true,
    ...sel,
    nativeToolsAllow: [NATIVE],
  } as unknown as AgentConfig;
  return buildToolset(
    cfg,
    {
      tenantId,
      instanceId: 1n,
      base: appDb,
      client: {} as ChatwootClient,
      conversationId: 0,
      threadId: `playground:${agentId}`,
    },
    { buildNativeTools },
  );
}

async function wipe(): Promise<void> {
  for (const table of [
    "agent_tool_selections",
    "agents",
    "tool_definitions",
    "code_tool_definitions",
    "integration_instances",
    "mcp_server_connections",
    "tool_renames",
    "audit_logs",
  ]) {
    await suDb.$executeRawUnsafe(
      `DELETE FROM ${table} WHERE tenant_id = $1`,
      tenantId,
    );
  }
}

describe.skipIf(!dbUp)("who answers to a tool name", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "owner", slug: `owner-${process.pid}` },
    });
    tenantId = t.id;
  });
  beforeEach(wipe);
  afterAll(async () => {
    if (dbUp && tenantId) {
      await wipe();
      await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${tenantId}`;
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  for (const c of CASES) {
    test(c.name, async () => {
      const http = await httpRow(c.tool, c.httpEnabled);
      const a = await suDb.agent.create({
        data: {
          tenantId,
          name: "A",
          systemPrompt: "x",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: {
            toolPreconditions: {
              [c.tool]: { kind: "attribute", scope: "contact", key: "cpf" },
            },
          } as never,
        },
      });
      await grantRow(a.id, { source: "HTTP", toolDefinitionId: http });
      await c.setup(a.id, http);

      // The assembly, and the owner the shared precedence names.
      const tools = await assembled(a.id);
      expect(sourceOf(tools.find((t) => t.name === c.tool))).toBe(c.winner);
      const sel = await runScopedOn(appDb, ctx(), (db) =>
        loadToolSelections(db, a.id),
      );
      expect(toolNameOwners(sel).get(c.tool)?.source ?? null).toBe(c.winner);

      // The rename.
      await updateToolDefinition(
        ctx(),
        http,
        { ...c.patch, name: RENAMED } as never,
        appDb,
      );
      const guards = Object.keys(
        (
          (
            await suDb.agent.findUniqueOrThrow({
              where: { id: a.id },
              select: { settings: true },
            })
          ).settings as { toolPreconditions: object }
        ).toolPreconditions,
      );
      expect(guards).toEqual([c.follows ? RENAMED : c.tool]);

      // The playground, after it.
      const after = await assembled(a.id);
      const saved = { [c.tool]: "ok" };
      const { targets, ids } = await runScopedOn(appDb, ctx(), async (db) => {
        const ids = await loadToolIdentities(db, a.id);
        return {
          targets: await renamedMockTargets(db, saved, ids.granted),
          ids,
        };
      });
      const mocks = mocksUnderCurrentNames(
        saved,
        targets,
        ids,
        new Set(after.map((t) => t.name)),
      );
      expect(Object.hasOwn(mocks, RENAMED)).toBe(c.mockFollows ?? c.follows);
    });
  }

  // A rename never takes a name another tool of the agent has, even one its precedence would win:
  // here the HTTP tool, assembled ahead of the toolpack, would push the integration's action out of
  // the agent's toolset in silence.
  for (const credentialRef of ["vault://agenda", null]) {
    test(`renaming onto the name of the agent's integration action (${credentialRef ? "with" : "without"} credential) is refused, and the action stays`, async () => {
      const http = await httpRow("agendar_b2", true);
      const a = await suDb.agent.create({
        data: {
          tenantId,
          name: "B2",
          systemPrompt: "x",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          // Without a reference to move, the grant alone puts the agent in the check.
          settings: (credentialRef
            ? {
                toolPreconditions: {
                  agendar_b2: {
                    kind: "attribute",
                    scope: "contact",
                    key: "cpf",
                  },
                },
              }
            : {}) as never,
        },
      });
      await grantRow(a.id, { source: "HTTP", toolDefinitionId: http });
      const inst = await suDb.integrationInstance.create({
        data: {
          tenantId,
          catalogType: "GOOGLE_CALENDAR",
          name: "Agenda",
          credentialRef,
        },
      });
      await grantRow(a.id, {
        source: "INTEGRATION",
        integrationInstanceId: inst.id,
        enabledTools: ["calendar_create_event"],
      });
      const before = await assembled(a.id);
      expect(
        sourceOf(before.find((t) => t.name === "calendar_create_event")),
      ).toBe("toolpack");
      await expect(
        updateToolDefinition(
          ctx(),
          http,
          { name: "calendar_create_event" } as never,
          appDb,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        translationKey: "errors.toolNameTakenForAgent",
        translationParams: { agent: "B2", name: "calendar_create_event" },
        message:
          'For agent "B2", an action of the integration "Agenda" already answers to "calendar_create_event".',
      });
      expect(
        (await suDb.toolDefinition.findUniqueOrThrow({ where: { id: http } }))
          .name,
      ).toBe("agendar_b2");
      const after = await assembled(a.id);
      expect(
        sourceOf(after.find((t) => t.name === "calendar_create_event")),
      ).toBe("toolpack");
      expect(after.some((t) => t.name === "agendar_b2")).toBe(true);
    });
  }

  // An MCP tool answers as `mcp__<server>__<tool>`, a name a custom tool cannot take: asking for it
  // stores the normalized name, and the agent keeps the MCP tool beside the renamed one.
  test("renaming onto the name of the agent's MCP tool stores another name, and both stay", async () => {
    const http = await httpRow("buscar_b2", true);
    const a = await suDb.agent.create({
      data: {
        tenantId,
        name: "B2",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
      },
    });
    await grantRow(a.id, { source: "HTTP", toolDefinitionId: http });
    const conn = await suDb.mcpServerConnection.create({
      data: {
        tenantId,
        name: "Agenda",
        transport: "streamable_http",
        url: "https://mcp.example.com",
      } as never,
    });
    await grantRow(a.id, {
      source: "MCP",
      mcpServerConnectionId: conn.id,
      enabledTools: ["search"],
    });
    await updateToolDefinition(
      ctx(),
      http,
      { name: "mcp__agenda__search" } as never,
      appDb,
    );
    const stored = (
      await suDb.toolDefinition.findUniqueOrThrow({ where: { id: http } })
    ).name;
    expect(normalizeToolName(stored)).not.toBe("mcp__agenda__search");
    const sel = await runScopedOn(appDb, ctx(), (db) =>
      loadToolSelections(db, a.id),
    );
    const owners = toolNameOwners(sel);
    expect(owners.get("mcp__agenda__search")).toEqual({
      source: "mcp",
      connId: conn.id,
    });
    expect(owners.get(normalizeToolName(stored))).toEqual({
      source: "http",
      id: http,
    });
  });

  // The code tool service asks the same of the row as it was.
  test("a disabled code tool beside a toolpack, enabled and renamed in one call: the guard stays", async () => {
    const code = await suDb.codeToolDefinition.create({
      data: {
        tenantId,
        name: "calendar_create_event",
        label: "x",
        description: "row:code",
        code: "return 1;",
        enabled: false,
      },
    });
    const a = await suDb.agent.create({
      data: {
        tenantId,
        name: "A",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        settings: {
          toolPreconditions: {
            calendar_create_event: {
              kind: "attribute",
              scope: "contact",
              key: "cpf",
            },
          },
        } as never,
      },
    });
    await grantRow(a.id, { source: "CODE", codeToolDefinitionId: code.id });
    await calendar(a.id, true);
    await updateCodeTool(
      ctx(),
      code.id,
      { enabled: true, name: RENAMED } as never,
      appDb,
    );
    const settings = (
      await suDb.agent.findUniqueOrThrow({
        where: { id: a.id },
        select: { settings: true },
      })
    ).settings as { toolPreconditions: object };
    expect(Object.keys(settings.toolPreconditions)).toEqual([
      "calendar_create_event",
    ]);
  });

  // A tool renamed onto a name a document template publishes later (`send_<slug>`, which the
  // assembly binds ahead of HTTP): a mock saved under the old name would stand in for the template.
  test("a mock does not follow a tool whose new name another source answers to", () => {
    const row = { kind: "http" as const, id: 1n, name: "send_orcamento" };
    const mocks = mocksUnderCurrentNames(
      { consultar: "ok" },
      new Map([["consultar", row]]),
      {
        owners: new Map([
          ["send_orcamento", { source: "document", templateId: 5n }],
        ]),
        rows: [row],
        granted: new Set(["http:1"]),
      },
      new Set(["send_orcamento"]),
    );
    expect(mocks).toEqual({ consultar: "ok" });
  });

  // With text choice on, `reply_as_text` is the native the assembly binds, so a custom tool under
  // that name is not what a rule on it reaches.
  test("a custom tool under reply_as_text is not granted while text choice answers to it", () => {
    const sel = {
      dataTableSelections: [],
      documentSelections: [],
      httpToolDefs: [{ id: 1n, name: "reply_as_text" }],
      codeToolDefs: [],
      mcpSelections: [],
      integrationSelections: [],
      ragConfig: null,
      nativeToolsAllow: undefined,
    } as unknown as Parameters<typeof grantedToolNames>[0];
    expect(grantedToolNames(sel).has("reply_as_text")).toBe(true);
    expect(grantedToolNames(sel, ["reply_as_text"]).has("reply_as_text")).toBe(
      false,
    );
  });

  // A native the agent's allowlist leaves out is not granted, so a rule on it is reported.
  test("the granted names follow the native allowlist", () => {
    const sel = {
      dataTableSelections: [],
      documentSelections: [],
      httpToolDefs: [{ id: 1n, name: "consultar" }],
      codeToolDefs: [],
      mcpSelections: [],
      integrationSelections: [],
      ragConfig: null,
      nativeToolsAllow: ["private_note"],
    } as unknown as Parameters<typeof grantedToolNames>[0];
    const granted = grantedToolNames(sel);
    expect(granted.has("private_note")).toBe(true);
    expect(granted.has("consultar")).toBe(true);
    expect(granted.has("set_labels")).toBe(false);
    expect(
      grantedToolNames({ ...sel, nativeToolsAllow: undefined }).has(
        "set_labels",
      ),
    ).toBe(true);
  });

  // Two servers named alike expose names either may own, which the engine refuses and the editor does
  // not offer: they are not granted, so the server-side health check reports a rule on one.
  test("an MCP name two servers may answer to is not granted", () => {
    const sel = {
      dataTableSelections: [],
      documentSelections: [],
      httpToolDefs: [],
      codeToolDefs: [],
      mcpSelections: [
        { connId: 1n, name: "Agenda", enabledTools: ["buscar"] },
        { connId: 2n, name: "agenda", enabledTools: ["buscar"] },
        { connId: 3n, name: "Estoque", enabledTools: ["consultar"] },
      ],
      integrationSelections: [],
      ragConfig: null,
    } as unknown as Parameters<typeof grantedToolNames>[0];
    const granted = grantedToolNames(sel);
    expect(granted.has("mcp__agenda__buscar")).toBe(false);
    expect(granted.has("mcp__estoque__consultar")).toBe(true);
  });

  // With nothing answering to the name, the row the agent grants is the one its references mean,
  // ahead of a row it does not grant that comes first.
  test("a name nothing answers to means the row the agent grants", () => {
    const row = customToolFor(
      {
        owners: new Map(),
        rows: [
          { kind: "http", id: 1n, name: "consultar" },
          { kind: "code", id: 2n, name: "consultar" },
        ],
        granted: new Set(["code:2"]),
      },
      "consultar",
    );
    expect(row).toEqual({ kind: "code", id: 2n, name: "consultar" });
  });
});
