import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import {
  type AgentConfig,
  buildToolset,
  type ToolsetCtx,
} from "@/graph/prepare";
import { buildNativeTools } from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CONTACT_AUTH_DEFAULTS } from "@/modules/contact-auth/settings";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";
import { HANDOFF_DEFAULTS } from "@/modules/handoff/settings";
import { SEND_IMAGE_DEFAULTS } from "@/modules/images/settings";
import { KANBAN_DEFAULTS } from "@/modules/kanban/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";

// A call refused on the basis it declared leaves a line in the flow log, with the declared value.
// Asked of the toolset the runtime builds, with the real native tools in it: the tool that refuses
// is the one that writes the line, and nothing in the test calls the reporter.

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

// `requireBasis`: the agent's `kanban.requireBasis`, as turn prep reads it from the settings.
function agentConfig(requireBasis: boolean): AgentConfig {
  return {
    agentId: 1n,
    contactDbId: null,
    conversationDbId: null,
    contactVoiceReply: null,
    dataTableSelections: [],
    documentSelections: [],
    handoffConfig: HANDOFF_DEFAULTS,
    kanbanConfig: { ...KANBAN_DEFAULTS, requireBasis },
    contactAuth: CONTACT_AUTH_DEFAULTS,
    sendImageConfig: SEND_IMAGE_DEFAULTS,
    crossInboxCaseConfig: CROSS_INBOX_CASE_DEFAULTS,
    chatwootContactId: null,
    httpToolContext: {},
    codeToolDefs: [],
    httpToolDefs: [],
    integrationSelections: [],
    mcpSelections: [],
    nativeToolsAllow: undefined,
    ragConfig: undefined,
    timezone: "America/Sao_Paulo",
    toolGuidance: {},
    toolPreconditions: {},
    transferWithSummary: true,
  } as unknown as AgentConfig;
}

// A Chatwoot with one card in "Novo" on a two-step board. Answers the reads that find the card,
// fails every other `get`/`list` the way an unreachable Chatwoot does, and records every other
// request. Building the toolset makes requests of its own, so a case empties the record once the
// tools exist.
function recordingClient() {
  const writes: string[] = [];
  const answers: Record<string, unknown> = {
    kanbanTaskForConversation: {
      id: 3,
      board_id: 1,
      board_step_id: 1,
      board: { name: "Funil" },
      title: "Pedido B18",
    },
    getKanbanTask: { board_step_id: 1 },
    listKanbanSteps: [
      { id: 1, name: "Novo" },
      { id: 2, name: "Fechado" },
    ],
  };
  const client = new Proxy(
    {},
    {
      get: (_t, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        if (method === "muted") return false;
        return async (...args: unknown[]) => {
          if (Object.hasOwn(answers, method)) return answers[method];
          if (method.startsWith("get") || method.startsWith("list"))
            throw new Error(`${method} is not answered here`);
          // The card's step is kept: a move is what the next read of the card says.
          if (method === "moveKanbanTask")
            answers.getKanbanTask = { board_step_id: args[1] };
          writes.push(method);
          return {};
        };
      },
    },
  ) as unknown as ChatwootClient;
  return { client, writes };
}

describe.skipIf(!dbUp)("a call refused on its declared basis", () => {
  let tenantId = 0n;
  beforeAll(async () => {
    tenantId = (
      await (su as PrismaClient).tenant.create({
        data: { name: "Motivo", slug: `declared-basis-${process.pid}` },
      })
    ).id;
  });
  afterAll(async () => {
    await clearFlowLog(su as PrismaClient, { tenantId });
    await su?.tenant.delete({ where: { id: tenantId } });
    await su?.$disconnect();
    await app?.$disconnect();
  });

  async function toolset(
    turnId: string,
    client: ChatwootClient,
    requireBasis = true,
  ) {
    const ctx: ToolsetCtx = {
      tenantId,
      instanceId: 1n,
      base: app as PrismaClient,
      client,
      conversationId: 77,
      threadId: `t-${process.pid}`,
    };
    const tools = await buildToolset(agentConfig(requireBasis), ctx, {
      flow: { tenantId, turnId, source: "inbox", base: app as PrismaClient },
      buildNativeTools,
    });
    return (name: string) =>
      tools.find((t) => t.name === name) as StructuredToolInterface;
  }
  const lines = async (turnId: string) =>
    (
      await flowLogRows(su as PrismaClient, {
        orderBy: { id: "asc" },
        where: { tenantId, turnId },
      })
    )
      .map((r) => ({
        stage: r.stage,
        level: r.level,
        status: r.status,
        detail: r.detail as Record<string, unknown>,
      }))
      .filter((l) => l.detail.phase === "basis_refused");

  test("is an info tool line that names the tool and the value declared", async () => {
    const turnId = `basis-refused-${process.pid}`;
    const { client, writes } = recordingClient();
    const tool = await toolset(turnId, client);
    writes.length = 0;
    const asked = await tool("kanban_move_card").invoke({
      basis: "asking",
      targetStep: "Fechado",
    });
    const pending = await tool("kanban_move_card").invoke({
      basis: "pending",
      targetStep: "Fechado",
    });
    expect(String(asked)).toEndWith('The card is in "Novo".');
    expect(String(pending)).toStartWith("Not moved:");
    expect(writes).toEqual([]);
    const got = await lines(turnId);
    // The writes are not awaited in call order, so the rows are compared by value, not by id.
    got.sort((a, b) =>
      String(a.detail.basis).localeCompare(String(b.detail.basis)),
    );
    expect(got).toEqual([
      {
        stage: "tool",
        level: "info",
        status: "skipped",
        detail: {
          tool: "kanban_move_card",
          phase: "basis_refused",
          basis: "asking",
        },
      },
      {
        stage: "tool",
        level: "info",
        status: "skipped",
        detail: {
          tool: "kanban_move_card",
          phase: "basis_refused",
          basis: "pending",
        },
      },
    ]);
  });

  // NOTE: the control of the case above, in the same toolset: a call that runs writes no such line,
  // so the line read there is the refusal's and not something every move leaves.
  test("a call that runs, with a basis or without one, leaves no such line", async () => {
    const turnId = `basis-ran-${process.pid}`;
    const { client, writes } = recordingClient();
    const tool = await toolset(turnId, client);
    writes.length = 0;
    await tool("kanban_move_card").invoke({
      basis: "happened",
      targetStep: "Fechado",
    });
    await tool("kanban_move_card").invoke({ targetStep: "Novo" });
    expect(writes).toEqual(["moveKanbanTask", "moveKanbanTask"]);
    expect(await lines(turnId)).toEqual([]);
  });

  // The agent's setting is what the toolset reads: without it the tool it builds has no basis, and
  // a call that carries a refusing word moves the card and leaves no line.
  test("an agent that does not ask for the basis gets the tool without it", async () => {
    const turnId = `basis-not-asked-${process.pid}`;
    const { client, writes } = recordingClient();
    const tool = await toolset(turnId, client, false);
    writes.length = 0;
    const declared = toJsonSchema(tool("kanban_move_card").schema) as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(declared.properties ?? {})).toEqual(["targetStep"]);
    await tool("kanban_move_card").invoke({
      basis: "asking",
      targetStep: "Fechado",
    });
    expect(writes).toEqual(["moveKanbanTask"]);
    expect(await lines(turnId)).toEqual([]);
  });

  // The declaration marks the basis required and typed, and no call is refused over it. A call the
  // schema refuses for another argument is reported for that argument alone.
  test("a call the schema refuses for another argument is not reported over its basis", async () => {
    const turnId = `basis-schema-${process.pid}`;
    const { client, writes } = recordingClient();
    const tool = await toolset(turnId, client);
    writes.length = 0;
    const refused = async (args: Record<string, unknown>) => {
      try {
        await tool("kanban_move_card").invoke(args);
      } catch (err) {
        return String((err as Error).message);
      }
      return "ran";
    };
    expect(await refused({ targetStep: 5 })).toContain(
      "did not match expected schema",
    );
    expect(await refused({ basis: 7, targetStep: 5 })).toContain(
      "did not match expected schema",
    );
    expect(writes).toEqual([]);
    const rows = await flowLogRows(su as PrismaClient, {
      orderBy: { id: "asc" },
      where: { tenantId, turnId },
    });
    const reported = rows
      .map(
        (r) => r.detail as { phase?: string; refused?: { issues?: string[] } },
      )
      .filter((d) => d.phase === "schema_refusal")
      .map((d) => d.refused?.issues);
    expect(reported).toEqual([
      ["targetStep: expected string, received number"],
      ["targetStep: expected string, received number"],
    ]);
  });
});
