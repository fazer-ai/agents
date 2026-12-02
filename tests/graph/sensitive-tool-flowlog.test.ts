import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { PrismaClient } from "@/../generated/prisma/client";
import { buildAgentGraph } from "@/graph/graph";
import { ToolFlowLogger } from "@/graph/tool-flowlog";
import { acted } from "@/graph/tools/call-scope";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { logSchemaRefusals } from "@/graph/tools/refusal-log";
import { markSensitiveTool } from "@/graph/tools/sensitive";
import { type FlowContext, withFlowStage } from "@/modules/flowlog/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { flowLogRows } from "../utils/flowlog";

// A tool marked sensitive leaves its line in the flow log (name, status, duration, size)
// and never its arguments or result, whatever the agent's `logToolValues` says, while a tool that is
// not marked, in the same turn, is still logged in full. The model still reads both results.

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
let tenantId = 0n;

function flowCtx(): FlowContext {
  return {
    tenantId,
    turnId: crypto.randomUUID(),
    source: "inbox",
    base: appDb,
    fullDetailRetentionDays: 7,
  };
}

const ARG_HIDDEN = "ARG-HIDDEN-7f3a";
const RESULT_HIDDEN = "RESULT-HIDDEN-91bd";
const ARG_OPEN = "ARG-OPEN-c40e";
const RESULT_OPEN = "RESULT-OPEN-5d21";

// First call asks for both tools in one batch, second answers in text. Records every message list.
class BatchThenReplyModel {
  seen: BaseMessage[][] = [];
  constructor(
    private readonly calls: { name: string; args: Record<string, unknown> }[],
  ) {}
  async invoke(): Promise<AIMessage> {
    return new AIMessage("ok");
  }
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(messages: BaseMessage[]): Promise<AIMessage> {
        self.seen.push(messages);
        n++;
        return n === 1
          ? new AIMessage({
              content: "",
              tool_calls: self.calls.map((c, i) => ({
                name: c.name,
                args: c.args,
                id: `call_${i}`,
              })),
            })
          : new AIMessage("pronto");
      },
    };
  }
}

function lookupTools(sensitive: boolean): StructuredToolInterface[] {
  const secret = failableTool(async () => acted(`found ${RESULT_HIDDEN}`), {
    name: "lookup_patient",
    description: "identity check",
    schema: z.object({ nome: z.string() }),
  });
  const open = failableTool(async () => acted(`found ${RESULT_OPEN}`), {
    name: "lookup_hours",
    description: "opening hours",
    schema: z.object({ q: z.string() }),
  });
  return [sensitive ? markSensitiveTool(secret) : secret, open];
}

type Row = {
  id: bigint;
  status: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  detail: unknown;
};

async function toolRows(turnId: string): Promise<Row[]> {
  return (await flowLogRows(suDb, {
    orderBy: { id: "asc" },
    where: { tenantId, turnId, stage: "tool" },
    select: {
      id: true,
      status: true,
      durationMs: true,
      errorMessage: true,
      detail: true,
    },
  })) as Row[];
}

async function keptTexts(lineId: bigint): Promise<string[]> {
  const rows = await suDb.$queryRaw<{ body: string }[]>`
    SELECT c.body FROM full_detail_refs r
    JOIN full_detail_contents c ON c.tenant_id = r.tenant_id AND c.hash = r.content_hash
    WHERE r.tenant_id = ${tenantId} AND r.execution_log_id = ${lineId}`;
  return rows.map((r) => r.body);
}

function lineOf(rows: Row[], tool: string): Row {
  const row = rows.find((r) => (r.detail as { tool?: string }).tool === tool);
  if (!row) throw new Error(`no line for ${tool}`);
  return row;
}

async function runTurn(sensitive: boolean) {
  const tools = lookupTools(sensitive);
  const model = new BatchThenReplyModel([
    { name: "lookup_patient", args: { nome: ARG_HIDDEN } },
    { name: "lookup_hours", args: { q: ARG_OPEN } },
  ]);
  const graph = buildAgentGraph({
    primary: { provider: "openai", model: "test-model" },
    model: model as unknown as BaseChatModel,
    systemPrompt: "Você é prestativa.",
    checkpointer: new MemorySaver(),
    tools,
  });
  const flow = flowCtx();
  await graph.invoke(
    { messages: [new HumanMessage("oi")] },
    {
      configurable: { thread_id: `sens-${crypto.randomUUID()}` },
      callbacks: [new ToolFlowLogger(flow, { logValues: true, tools })],
    },
  );
  return { flow, model, rows: await toolRows(flow.turnId) };
}

describe.skipIf(!dbUp)("sensitive tools in the flow log", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "SENS", slug: `sens-${process.pid}` },
    });
    tenantId = t.id;
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "full_detail_refs",
        "full_detail_contents",
        "execution_logs",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("with logToolValues on, the sensitive tool's line keeps its identity and size and no value; its sibling keeps everything", async () => {
    const { model, rows } = await runTurn(true);
    const secret = lineOf(rows, "lookup_patient");
    const open = lineOf(rows, "lookup_hours");

    expect(secret.status).toBe("ok");
    expect(secret.durationMs).not.toBeNull();
    expect(
      (secret.detail as { resultSize?: { chars?: number } }).resultSize?.chars,
    ).toBe(`found ${RESULT_HIDDEN}`.length);
    const secretStored = JSON.stringify(secret.detail);
    expect(secretStored).not.toContain(ARG_HIDDEN);
    expect(secretStored).not.toContain(RESULT_HIDDEN);
    expect(await keptTexts(secret.id)).toEqual([]);

    const openStored = JSON.stringify(open.detail);
    expect(openStored).toContain(ARG_OPEN);
    expect(openStored).toContain(RESULT_OPEN);
    expect((await keptTexts(open.id)).join("")).toContain(RESULT_OPEN);

    // The model read both results, untouched.
    const second = model.seen[1] ?? [];
    const results = second
      .filter((m): m is ToolMessage => m instanceof ToolMessage)
      .map((m) => String(m.content));
    expect(results.some((r) => r.includes(RESULT_HIDDEN))).toBe(true);
    expect(results.some((r) => r.includes(RESULT_OPEN))).toBe(true);
    // The sensitive answer carries the mark a later turn's replay is recognized by; the other not.
    const marks = second
      .filter((m): m is ToolMessage => m instanceof ToolMessage)
      .map((m) => [m.name, m.additional_kwargs?.fazerSensitive === true]);
    expect(marks).toContainEqual(["lookup_patient", true]);
    expect(marks).toContainEqual(["lookup_hours", false]);
    // And so does the step that asked for it, checkpointed before any answer exists.
    const step = second.find((m) => m instanceof AIMessage);
    expect(step?.additional_kwargs?.fazerSensitive).toBe(true);
  });

  test("with the flag off, neither the step nor the answers are marked", async () => {
    const { model } = await runTurn(false);
    const second = model.seen[1] ?? [];
    expect(
      second.some((m) => m.additional_kwargs?.fazerSensitive === true),
    ).toBe(false);
  });

  test("with the flag off, the same turn logs both tools in full", async () => {
    const { rows } = await runTurn(false);
    const stored = JSON.stringify(lineOf(rows, "lookup_patient").detail);
    expect(stored).toContain(ARG_HIDDEN);
    expect(stored).toContain(RESULT_HIDDEN);
  });

  test("a sensitive tool's returned failure keeps only the line we wrote, even with logToolValues on", async () => {
    const tool = markSensitiveTool(
      failableTool(
        async () => toolFailure(`HTTP 422\n{"erro":"${RESULT_HIDDEN}"}`),
        {
          name: "lookup_patient",
          description: "identity check",
          schema: z.object({ nome: z.string() }),
        },
      ),
    );
    const flow = flowCtx();
    const logger = new ToolFlowLogger(flow, { logValues: true, tools: [tool] });
    logger.handleToolStart(
      {} as never,
      JSON.stringify({ nome: ARG_HIDDEN }),
      "run-fail",
      undefined,
      undefined,
      undefined,
      "lookup_patient",
    );
    logger.handleToolEnd(
      new ToolMessage({
        status: "error",
        content: `HTTP 422\n{"erro":"${RESULT_HIDDEN}"}`,
        tool_call_id: "c1",
        name: "lookup_patient",
      }),
      "run-fail",
    );
    logger.handleToolStart(
      {} as never,
      JSON.stringify({ nome: ARG_HIDDEN }),
      "run-throw",
      undefined,
      undefined,
      undefined,
      "lookup_patient",
    );
    logger.handleToolError(
      new Error(`request failed\n${RESULT_HIDDEN}`),
      "run-throw",
    );
    // A code tool's failure is its own code's message, value on the first line included.
    logger.handleToolStart(
      {} as never,
      JSON.stringify({ nome: ARG_HIDDEN }),
      "run-code",
      undefined,
      undefined,
      undefined,
      "lookup_patient",
    );
    logger.handleToolEnd(
      new ToolMessage({
        status: "error",
        content: `invalid name ${ARG_HIDDEN}`,
        tool_call_id: "c2",
        name: "lookup_patient",
      }),
      "run-code",
    );
    logger.settle();
    const rows = await toolRows(flow.turnId);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const returned = rows.find(
      (r) => "output" in (r.detail as Record<string, unknown>),
    );
    expect(returned?.status).toBe("error");
    expect(returned?.errorMessage).toBe("HTTP 422");
    expect(rows.map((r) => r.errorMessage)).toContain(
      "failed (sensitive tool, detail not recorded)",
    );
    for (const r of rows) {
      const all = JSON.stringify([r.detail, r.errorMessage]);
      expect(all).not.toContain(RESULT_HIDDEN);
      expect(all).not.toContain(ARG_HIDDEN);
    }
  });

  test("a model call that read a sensitive result and failed quoting it records no error text", async () => {
    const flow = flowCtx();
    for (const allowed of [false, true]) {
      await withFlowStage(
        flow,
        "generate",
        { errorTextAllowed: () => allowed },
        async () => {
          throw new Error(`invalid request: ${RESULT_HIDDEN}`);
        },
      ).catch(() => undefined);
    }
    const rows = (await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, turnId: flow.turnId, stage: "generate" },
      select: { errorMessage: true },
    })) as { errorMessage: string | null }[];
    // Written fire-and-forget, so in either order.
    const messages = rows.map((r) => r.errorMessage ?? "").sort();
    expect(messages).toHaveLength(2);
    expect(messages.filter((m) => m.includes(RESULT_HIDDEN))).toHaveLength(1);
    expect(messages).toContain(
      "failed (sensitive tool read, detail not recorded)",
    );
  });

  test("a schema refusal of a sensitive tool records the shape, never the value; a plain tool's keeps the value", async () => {
    const make = (name: string) =>
      failableTool(async () => acted("never"), {
        name,
        description: "numeric",
        schema: z.object({ idade: z.number() }),
      });
    const flow = flowCtx();
    const [secret, open] = logSchemaRefusals(
      [markSensitiveTool(make("check_secret")), make("check_open")],
      flow,
      true,
    );
    for (const [t, v] of [
      [secret, ARG_HIDDEN],
      [open, ARG_OPEN],
    ] as const) {
      await t
        ?.invoke({
          name: t.name,
          args: { idade: v },
          id: "c",
          type: "tool_call",
        })
        .catch(() => undefined);
    }
    const rows = await toolRows(flow.turnId);
    const s = lineOf(rows, "check_secret");
    const o = lineOf(rows, "check_open");
    expect(s.status).toBe("skipped");
    expect(JSON.stringify(s.detail)).not.toContain(ARG_HIDDEN);
    expect((s.detail as { args?: unknown }).args).toEqual({
      idade: `string(${ARG_HIDDEN.length})`,
    });
    expect(JSON.stringify(o.detail)).toContain(ARG_OPEN);
  });
});
