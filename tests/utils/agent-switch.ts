import type { BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import type { AgentNudge } from "@/graph/nudge";
import { runAgentNudge } from "@/graph/nudge";
import { runAgentTurn } from "@/graph/runtime";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { runCompaction } from "@/modules/memory/compact";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "./chatwoot";
import { flowLogRows } from "./flowlog";
import { outboundUrl } from "./outbound";

// Two agents on one inbox, run through the real turn and nudge with the real adapter of each
// provider. Only `fetch` is fake: it answers in the provider's own shape from a script and keeps
// every request body, which is what a test about "what the model receives" has to read.

export type ProviderKey =
  | "openai"
  | "openai-responses"
  | "anthropic"
  | "google"
  | "deepseek"
  | "openrouter"
  | "openai-compatible";

export interface ScriptStep {
  text?: string;
  // Reasoning written before the text and the calls, in the provider's own form.
  thinking?: string;
  calls?: { name: string; args: Record<string, unknown>; id?: string }[];
  // The provider refuses this request, and the turn throws.
  fail?: true;
  // Runs before the answer is returned: a newer customer message, a rebind.
  before?: () => void | Promise<void>;
}

const LOOKUP = "consulta";
// The same lookup, with a holding message the customer reads before it runs.
const SLOW_LOOKUP = "consulta_lenta";
// The head of a PNG, which is what the image tool reads the type from.
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

const MODEL_CONFIG: Record<ProviderKey, Record<string, unknown>> = {
  openai: { provider: "openai", model: "gpt-5.4-mini" },
  "openai-responses": {
    provider: "openai",
    model: "gpt-5.6-luna",
    reasoningEffort: "high",
  },
  anthropic: { provider: "anthropic", model: "claude-sonnet-5" },
  google: { provider: "google", model: "gemini-3-flash-preview" },
  deepseek: { provider: "deepseek", model: "deepseek-chat" },
  openrouter: { provider: "openrouter", model: "z-ai/glm-5" },
  "openai-compatible": {
    provider: "openai-compatible",
    model: "local",
    baseURL: outboundUrl("/v1", 20),
  },
};

export interface Request {
  url: string;
  raw: string;
  body: Record<string, unknown>;
}

let sequence = 0;

function answer(url: string, step: ScriptStep, model: unknown): Response {
  const n = ++sequence;
  const calls = (step.calls ?? []).map((c, i) => ({
    ...c,
    id: c.id ?? `call_${n}_${i}`,
  }));
  if (url.includes("generateContent")) {
    return Response.json({
      candidates: [
        {
          index: 0,
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              ...(step.thinking
                ? [{ text: step.thinking, thought: true }]
                : []),
              ...(step.text ? [{ text: step.text }] : []),
              ...calls.map((c) => ({
                functionCall: { name: c.name, args: c.args },
                thoughtSignature: `sig_${c.id}`,
              })),
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 4,
        totalTokenCount: 7,
      },
    });
  }
  if (url.includes("/messages")) {
    return Response.json({
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      model,
      stop_reason: calls.length > 0 ? "tool_use" : "end_turn",
      stop_sequence: null,
      content: [
        ...(step.thinking
          ? [
              {
                type: "thinking",
                thinking: step.thinking,
                signature: `sig_${n}`,
              },
            ]
          : []),
        ...(step.text ? [{ type: "text", text: step.text }] : []),
        ...calls.map((c) => ({
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: c.args,
        })),
      ],
      usage: { input_tokens: 3, output_tokens: 4 },
    });
  }
  if (url.includes("/responses")) {
    return Response.json({
      id: `resp_${n}`,
      object: "response",
      created_at: 0,
      model,
      status: "completed",
      output: [
        ...(step.thinking
          ? [
              {
                id: `rs_${n}`,
                type: "reasoning",
                summary: [{ type: "summary_text", text: step.thinking }],
                encrypted_content: `enc_${n}`,
              },
            ]
          : []),
        ...(step.text
          ? [
              {
                id: `msg_${n}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  { type: "output_text", text: step.text, annotations: [] },
                ],
              },
            ]
          : []),
        ...calls.map((c) => ({
          id: `fc_${c.id}`,
          type: "function_call",
          call_id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.args),
          status: "completed",
        })),
      ],
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    });
  }
  return Response.json({
    id: `chatcmpl-${n}`,
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: step.text ?? null,
          ...(step.thinking && url.includes("deepseek")
            ? { reasoning_content: step.thinking }
            : {}),
          ...(calls.length > 0
            ? {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              }
            : {}),
        },
        finish_reason: calls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  });
}

// Runs `run` with the provider scripted. A request to the lookup tool's host answers with the
// query it was asked, so each result is told apart.
export async function withScript<T>(
  script: ScriptStep[],
  run: () => Promise<T>,
): Promise<{ out: T | Error; requests: Request[] }> {
  const requests: Request[] = [];
  const steps = [...script];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | globalThis.Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    const parsed = new URL(url);
    if (parsed.pathname.includes("/picture")) return new Response(PNG);
    if (parsed.pathname.includes("/lookup") && parsed.searchParams.has("down"))
      return new Response("indisponível", { status: 503 });
    if (parsed.pathname.includes("/lookup"))
      return Response.json({ found: `RES-${parsed.searchParams.get("q")}` });
    const raw = String(
      init?.body ?? (input instanceof Request ? await input.text() : "{}"),
    );
    const body = JSON.parse(raw) as Record<string, unknown>;
    requests.push({ url, raw, body });
    const step = steps.shift();
    if (!step) throw new Error(`no scripted answer left for ${url}`);
    await step.before?.();
    if (step.fail)
      return Response.json(
        { error: { message: "refused by the script", code: 400 } },
        { status: 400 },
      );
    return answer(url, step, body.model);
  }) as unknown as typeof fetch;
  try {
    const out = await run().catch((e: unknown) =>
      e instanceof Error ? e : new Error(String(e)),
    );
    return { out, requests };
  } finally {
    globalThis.fetch = original;
  }
}

export type AgentName = "A" | "B" | "C";

export interface TurnInput {
  agent: AgentName;
  id: number;
  text: string;
  script: ScriptStep[];
  // A message the customer sent while the model wrote: the reply is superseded.
  newer?: { id: number; content: string };
  // The operator's endpoint, asked about the reply when the agent's settings name one.
  externalCheck?: NonNullable<
    Parameters<typeof runAgentTurn>[0]["deps"]
  >["externalCheck"];
}

export interface Conversation {
  turn: (t: TurnInput) => Promise<{ out: unknown; requests: Request[] }>;
  nudge: (n: {
    agent: AgentName;
    nudge: AgentNudge;
    script: ScriptStep[];
    runKey?: string;
  }) => Promise<{ out: unknown; requests: Request[] }>;
  stored: () => Promise<BaseMessage[]>;
  write: (messages: BaseMessage[]) => Promise<void>;
  sent: string[];
  // The next sends to the customer fail.
  breakSends: (broken: boolean) => void;
  // A person took the conversation at the hand-over and gave it back to the bot.
  handBack: () => Promise<void>;
  // Summarizes the attendance as an ended one, with the agent given.
  compact: (
    agent: AgentName,
    script: ScriptStep[],
  ) => Promise<{ out: unknown; requests: Request[] }>;
  generateDetails: () => Promise<Record<string, unknown>[]>;
}

export interface AgentSwitch {
  up: boolean;
  setUp: () => Promise<void>;
  tearDown: () => Promise<void>;
  agentId: (name: AgentName) => bigint;
  // The inbox answers with this agent from now on.
  bind: (name: AgentName) => Promise<void>;
  // The vault reference of the seeded credential.
  keyRef: () => string;
  configure: (
    name: AgentName,
    provider: ProviderKey,
    settings?: Record<string, unknown>,
  ) => Promise<void>;
  // `contactInboxId`: the thread is the contact's, as in production, and an ended attendance can be
  // summarized. Without it the thread is the conversation's.
  conversation: (id: number, contactInboxId?: number) => Promise<Conversation>;
}

export async function agentSwitch(slug: string): Promise<AgentSwitch> {
  const appUrl = process.env.TEST_APP_DATABASE_URL;
  const suUrl = process.env.MIGRATION_DATABASE_URL;
  let up = false;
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
      up = true;
    } catch (err) {
      up = dbProbeFailed(err);
    }
  }
  const suDb = su as PrismaClient;
  const appDb = app as PrismaClient;
  let tenantId = 0n;
  let instanceId = 0n;
  let inboxId = 0n;
  let keyId = 0n;
  const agents = new Map<AgentName, bigint>();

  const agentId = (name: AgentName): bigint => agents.get(name) as bigint;

  const configure: AgentSwitch["configure"] = async (
    name,
    provider,
    settings,
  ) => {
    await suDb.agent.update({
      where: { id: agentId(name) },
      data: {
        modelConfig: {
          ...MODEL_CONFIG[provider],
          credentialRef: `vault:${keyId}`,
        } as never,
        settings: { split: { enabled: false }, ...settings } as never,
      },
    });
  };

  const bind = async (name: AgentName) => {
    await suDb.inbox.update({
      where: { id: inboxId },
      data: { agentId: agentId(name) },
    });
  };

  const setUp = async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: slug, slug: `${slug}-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 9,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      })
    ).id;
    keyId = (
      await suDb.vaultEntry.create({
        data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
        select: { id: true },
      })
    ).id;
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: LOOKUP,
        label: "Consulta",
        method: "GET",
        urlTemplate: `${outboundUrl("/lookup")}?q={{q}}`,
        allowedHosts: [new URL(outboundUrl()).host],
        inputSchema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        },
      },
    });
    const slow = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: SLOW_LOOKUP,
        label: "Consulta lenta",
        method: "GET",
        urlTemplate: `${outboundUrl("/lookup")}?q={{q}}&down=1`,
        allowedHosts: [new URL(outboundUrl()).host],
        ackEnabled: true,
        ackMessage: "Um instante",
        inputSchema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        },
      },
    });
    for (const name of ["A", "B", "C"] as const) {
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: `Agente ${name}`,
          systemPrompt: `PROMPT-${name}`,
          modelConfig: {
            ...MODEL_CONFIG.openai,
            credentialRef: `vault:${keyId}`,
          } as never,
          settings: { split: { enabled: false } },
        },
      });
      agents.set(name, agent.id);
      for (const toolDefinitionId of [tool.id, slow.id])
        await suDb.agentToolSelection.create({
          data: {
            tenantId,
            agentId: agent.id,
            source: "HTTP",
            toolDefinitionId,
            enabledTools: [],
            knowledgeBaseIds: [],
          },
        });
      await suDb.agentToolSelection.create({
        data: {
          tenantId,
          agentId: agent.id,
          source: "NATIVE",
          enabledTools: [
            "private_note",
            "skip_reply",
            "handoff_to_human",
            "send_image",
          ],
          knowledgeBaseIds: [],
        },
      });
    }
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: agentId("A"),
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `${slug}-route-${process.pid}`,
        name: "Bot",
      },
    });
    inboxId = (
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7,
          name: "Suporte",
          agentId: agentId("A"),
        },
      })
    ).id;
  };

  const tearDown = async () => {
    if (tenantId) {
      for (const table of [
        "scheduler_jobs",
        "attendance_summaries",
        "execution_logs",
        "llm_usage",
        "agent_threads",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
        "agent_tool_selections",
        "tool_definitions",
        "agents",
        "vault_entries",
        "chatwoot_instances",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb?.$disconnect();
    await appDb?.$disconnect();
  };

  const conversation = async (
    convId: number,
    contactInboxId?: number,
  ): Promise<Conversation> => {
    const threadId = `${tenantId}:${instanceId}:${convId}`;
    const row = await suDb.conversation.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootConversationId: convId,
        status: "pending",
        inboxId,
        threadId,
        lastEventAt: new Date(),
        ...(contactInboxId === undefined ? {} : { contactInboxId }),
      },
    });
    if (contactInboxId !== undefined)
      await suDb.agentThread.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          contactInboxId,
          threadId: contactInboxThreadId(tenantId, instanceId, contactInboxId),
          lastConversationId: convId,
        },
      });
    const checkpointer = new MemorySaver();
    const sent: string[] = [];
    let page: { id: number; content: string }[] = [];
    let broken = false;
    const post = (content: string) => {
      if (broken) throw new Error("refused by the channel");
      sent.push(content);
      return {};
    };
    const client = {
      getMessages: async () => ({
        payload: page.map((m) => ({
          id: m.id,
          content: m.content,
          message_type: 0,
          private: false,
          created_at: Math.floor(Date.now() / 1000),
        })),
      }),
      sendMessage: async (_c: number, content: string) => post(content),
      sendFileAttachment: async (
        _c: number,
        _bytes: ArrayBuffer,
        _name: string,
        _mime: string,
        opts: { caption?: string },
      ) => post(opts.caption ?? ""),
      toggleStatus: async () => ({}),
      sendPrivateNote: async () => ({}),
      toggleTyping: async () => ({}),
      getConversation: async () => ({
        id: convId,
        status: "pending",
        meta: { assignee_type: null, assignee: null },
      }),
    } as unknown as ChatwootClient;
    const deps = { makeClient: async () => client, checkpointer };
    const config = {
      configurable: {
        thread_id:
          contactInboxId === undefined
            ? threadId
            : contactInboxThreadId(tenantId, instanceId, contactInboxId),
      },
    };
    return {
      sent,
      breakSends: (b) => {
        broken = b;
      },
      handBack: async () => {
        await suDb.conversation.update({
          where: { id: row.id },
          data: { status: "pending", assigneeType: null, assigneeId: null },
        });
      },
      turn: async (t) => {
        await bind(t.agent);
        page = [{ id: t.id, content: t.text }, ...(t.newer ? [t.newer] : [])];
        return withScript(t.script, () =>
          runAgentTurn({
            tenantId,
            instanceId,
            agentBotId: 9,
            event: {
              event: "message_created",
              conversationId: convId,
              inboxId: 7,
              status: "pending",
              assigneeType: null,
              assigneeId: null,
              assigneeName: null,
              contactInboxId: contactInboxId ?? null,
              message: {
                id: t.id,
                content: t.text,
                messageType: "incoming",
                private: false,
              },
            },
            base: appDb,
            deps: t.externalCheck
              ? { ...deps, externalCheck: t.externalCheck }
              : deps,
          }),
        );
      },
      nudge: async (n) => {
        await bind(n.agent);
        return withScript(n.script, () =>
          runAgentNudge({
            ifNotOurs: "note",
            tenantId,
            threadId,
            nudge: n.nudge,
            ...(n.runKey ? { runKey: n.runKey } : {}),
            base: appDb,
            deps: { ...deps, persistUsage: async () => {} },
          }),
        );
      },
      stored: async () =>
        ((
          (await buildThreadStateGraph(checkpointer).getState(config))
            .values as { messages?: BaseMessage[] }
        ).messages ?? []) as BaseMessage[],
      write: async (messages) => {
        await buildThreadStateGraph(checkpointer).updateState(
          config,
          { messages },
          THREAD_STATE_NODE,
        );
      },
      compact: async (agent, script) => {
        const setStatus = (status: "pending" | "resolved") =>
          suDb.conversation.updateMany({
            where: { tenantId, chatwootConversationId: convId },
            data: { status },
          });
        await setStatus("resolved");
        const ran = await withScript(script, () =>
          runCompaction(
            tenantId,
            {
              instanceId,
              contactInboxId: contactInboxId as number,
              conversationId: convId,
              agentId: agentId(agent),
              reason: "resolved",
            },
            appDb,
            { checkpointer },
          ),
        );
        await setStatus("pending");
        return ran;
      },
      generateDetails: async () =>
        (
          await flowLogRows(suDb, {
            orderBy: { id: "asc" },
            where: { tenantId, conversationId: row.id, stage: "generate" },
            select: { detail: true },
          })
        ).map((r) => (r.detail ?? {}) as Record<string, unknown>),
    };
  };

  return {
    up,
    setUp,
    tearDown,
    agentId,
    keyRef: () => `vault:${keyId}`,
    bind,
    configure,
    conversation,
  };
}
