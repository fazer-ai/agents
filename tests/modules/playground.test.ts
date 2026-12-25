import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { stampedSentAt } from "@/graph/markers";
import { loadAgentConfig } from "@/graph/prepare";
import { FOLLOWUP_SKIP_SENTINEL, SKIP_REPLY_TOOL } from "@/graph/silence";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { REPLY_AS_TEXT_TOOL } from "@/graph/tools/reply-as-text";
import { markedSensitive } from "@/graph/tools/sensitive";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  listPlaygroundTools,
  runPlaygroundAudioTurn,
  runPlaygroundFollowup,
  runPlaygroundTurn,
  toPlaygroundInvokeError,
} from "@/modules/playground/service";
import { newPlaygroundThreadId } from "@/modules/playground/thread";
import { dbProbeFailed } from "@/tests/db-gate";
import { flowLogRows } from "../utils/flowlog";
import { captureProcessLog } from "../utils/process-log";
import {
  ScriptedCaptureModel,
  UsageReportingModel,
} from "../utils/scripted-models";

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
let agentOk = 0n;
let agentAudio = 0n;
let agentNoKey = 0n;
let agentDisabled = 0n;
let agentTools = 0n;
let llmRef = "";

const REPLY = "Oi! Sou o agente de teste.";
const fakeModel = () => new FakeListChatModel({ responses: [REPLY] });
const deps = () => ({ makeModel: fakeModel, checkpointer: new MemorySaver() });
function ctx(t: bigint): TenantContext {
  return { tenantId: t, userId: null, role: "TENANT_ADMIN" };
}

// What the thread actually HOLDS after a turn, read through the same minimal graph the rollback
// writes through — the checkpointer's own view, not the value the service returned.
async function threadMessages(
  checkpointer: MemorySaver,
  threadId: string,
): Promise<BaseMessage[]> {
  const state = await buildThreadStateGraph(checkpointer).getState({
    configurable: { thread_id: threadId },
  });
  return ((state.values as { messages?: BaseMessage[] }).messages ??
    []) as BaseMessage[];
}

describe.skipIf(!dbUp)("playground", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "PG", slug: `pg-${process.pid}` },
    });
    tenantId = t.id;
    const mc = (ref: string) => ({
      provider: "openai",
      model: "gpt-4o-mini",
      credentialRef: ref,
    });
    const llmKeyId = (
      await suDb.vaultEntry.create({
        data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
        select: { id: true },
      })
    ).id;
    llmRef = `vault:${llmKeyId}`;
    // Audio replies on: a voice-provider key of its own, and the speech rewrite left on (the default).
    const ttsKeyId = (
      await suDb.vaultEntry.create({
        data: { tenantId, name: "tts-key", secret: encryptJson("sk-tts") },
        select: { id: true },
      })
    ).id;
    agentAudio = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Audio",
          systemPrompt: "x",
          modelConfig: mc(`vault:${llmKeyId}`),
          settings: {
            tts: {
              mode: "never",
              provider: "openai",
              credentialRef: `vault:${ttsKeyId}`,
              normalize: true,
            },
          },
        },
      })
    ).id;
    agentOk = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Ok",
          systemPrompt: "x",
          modelConfig: mc(`vault:${llmKeyId}`),
        },
      })
    ).id;
    agentNoKey = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "NoKey",
          systemPrompt: "x",
          modelConfig: mc("vault:999999999"),
        },
      })
    ).id;
    agentDisabled = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Disabled",
          systemPrompt: "x",
          enabled: false,
          modelConfig: mc(`vault:${llmKeyId}`),
        },
      })
    ).id;
    // An agent with a mix of tool sources, to exercise listPlaygroundTools categorization.
    agentTools = (
      await suDb.agent.create({
        data: {
          tenantId,
          name: "Tools",
          systemPrompt: "x",
          modelConfig: mc(`vault:${llmKeyId}`),
        },
      })
    ).id;
    const td = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "get_weather",
        label: "Get weather",
        urlTemplate: "https://api.example.com/weather",
        allowedHosts: ["api.example.com"],
      },
    });
    const kb = await suDb.knowledgeBase.create({
      data: { tenantId, name: "KB" },
    });
    await suDb.agentToolSelection.createMany({
      data: [
        // Native allowlist: one conversation tool (simulated) + one utility tool (runs real).
        {
          tenantId,
          agentId: agentTools,
          source: "NATIVE",
          enabledTools: ["handoff_to_human", "calculator"],
          knowledgeBaseIds: [],
        },
        {
          tenantId,
          agentId: agentTools,
          source: "HTTP",
          toolDefinitionId: td.id,
          enabledTools: [],
          knowledgeBaseIds: [],
        },
        {
          tenantId,
          agentId: agentTools,
          source: "RAG",
          enabledTools: ["search_knowledge"],
          knowledgeBaseIds: [kb.id],
        },
      ],
    });
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "playground_media",
        "llm_usage",
        "agent_tool_selections",
        "tool_definitions",
        "knowledge_bases",
        "agents",
        "vault_entries",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("a turn returns the reply and a tenant+agent-fenced thread id", async () => {
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      base: appDb,
      deps: deps(),
    });
    expect(r.reply).toBe(REPLY);
    expect(r.threadId.startsWith(`${tenantId}:playground:${agentOk}:`)).toBe(
      true,
    );
  });

  // NOTE: emptying the REPLY does not empty the THREAD: `graph.invoke` checkpoints the raw message
  // before the rule runs, and on a multi-turn session the next turn would read one more sentinel
  // answer, the compounding the inbox path rolls back (production fidelity, `docs/playground.md`).
  test("a token-silenced playground turn leaves nothing behind in the thread", async () => {
    const checkpointer = new MemorySaver();
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({ responses: [FOLLOWUP_SKIP_SENTINEL] }),
        checkpointer,
      },
    });
    expect(r.reply).toBe("");
    const after = await threadMessages(checkpointer, r.threadId);
    expect(after.filter((m) => m.getType() === "ai")).toHaveLength(0);
    // The CUSTOMER's message is not the turn's to take back — the reactive plan's whole distinction
    // from the proactive one.
    expect(after.map((m) => String(m.content))).toEqual(["oi"]);
  });

  // Positive control: the same machinery must leave a REAL answer standing, or the assertion above
  // would pass on a rollback that eats every reply.
  test("an ordinary playground turn keeps its reply in the thread", async () => {
    const checkpointer = new MemorySaver();
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      base: appDb,
      deps: { makeModel: fakeModel, checkpointer },
    });
    const after = await threadMessages(checkpointer, r.threadId);
    expect(after.map((m) => String(m.content))).toEqual(["oi", REPLY]);
  });

  test("a playground reply carrying a stray sentinel is left intact", async () => {
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      base: appDb,
      deps: {
        makeModel: () =>
          new FakeListChatModel({
            responses: [`${FOLLOWUP_SKIP_SENTINEL} Claro, posso ajudar.`],
          }),
        checkpointer: new MemorySaver(),
      },
    });
    // NOTE: carried, not edited out (docs/graph.md: never strip a real reply).
    expect(r.reply).toBe(`${FOLLOWUP_SKIP_SENTINEL} Claro, posso ajudar.`);
  });

  // NOTE: the operator hears the rendering the customer hears. In the order the operator meets
  // them: the voice provider is handed the REWRITTEN text, the audio is saved against the turn, and
  // the rewrite is billed as its own row tagged playground (out of the dashboard, never an alert).
  test("an audio reply is rewritten for speech, saved, and billed as playground usage", async () => {
    const spoken: string[] = [];
    const ttsFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      if (typeof body.input === "string") spoken.push(body.input);
      return new Response(new ArrayBuffer(16), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as unknown as typeof fetch;
    const rewritten = "Oi! Sou o agente de teste, falado.";
    const model = new UsageReportingModel([REPLY, rewritten]);
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentAudio,
      message: "oi",
      forceAudio: true,
      base: appDb,
      deps: {
        makeModel: () => model as unknown as BaseChatModel,
        checkpointer: new MemorySaver(),
        ttsFetch,
      },
    });
    expect(r.reply).toBe(REPLY);
    expect(spoken).toEqual([rewritten]);
    expect(r.ttsMediaId).toBeDefined();
    const media = await suDb.playgroundMedia.findFirst({
      where: { tenantId, threadId: r.threadId, kind: "tts_audio" },
      select: { mime: true },
    });
    // The container is the service's decision (channel format), not the fake provider's header.
    expect(media?.mime).toMatch(/^audio\//);
    const usage = await suDb.llmUsage.findMany({
      where: { tenantId, threadId: r.threadId },
      select: { node: true, source: true },
      orderBy: { id: "asc" },
    });
    expect(usage).toEqual([
      { node: "agent", source: "playground" },
      { node: "tts_normalize", source: "playground" },
    ]);
  });

  // A playground session whose thread already holds a sensitive tool's call and result. The reply
  // quotes the result, and the speech rewrite's provider rejects it quoting it back, after the graph
  // returned. The process log keeps the status and none of that text; the audio still goes out.
  test("a speech rewrite rejected after a sensitive turn is logged without its text", async () => {
    const QUOTED = "LAUDO-PLAYGROUND-8b2e";
    const MARK = "NORMALIZADOR-RECUSOU-51c0";
    const spoken: string[] = [];
    const ttsFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      if (typeof body.input === "string") spoken.push(body.input);
      return new Response(new ArrayBuffer(16), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as unknown as typeof fetch;
    const reply = `Seu laudo diz ${QUOTED}.`;
    let call = 0;
    const model = new (class extends UsageReportingModel {
      override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        call += 1;
        if (call > 1)
          throw Object.assign(
            new Error(`${MARK}: ${JSON.stringify(messages)}`),
            { status: 400 },
          );
        return super._generate(messages);
      }
    })([reply]);
    const checkpointer = new MemorySaver();
    const threadId = newPlaygroundThreadId(tenantId, agentAudio);
    const graph = buildThreadStateGraph(checkpointer);
    for (const m of [
      new HumanMessage("pode ver meu laudo?"),
      markedSensitive(
        new AIMessage({
          content: "",
          tool_calls: [{ name: "consultar_laudo", args: {}, id: "l1" }],
        }),
      ),
      markedSensitive(
        new ToolMessage({
          content: QUOTED,
          tool_call_id: "l1",
          name: "consultar_laudo",
        }),
      ),
      new AIMessage("Achei."),
    ]) {
      await graph.updateState(
        { configurable: { thread_id: threadId } },
        { messages: [m] },
        THREAD_STATE_NODE,
      );
    }
    const capture = captureProcessLog();
    let r: Awaited<ReturnType<typeof runPlaygroundTurn>>;
    try {
      r = await runPlaygroundTurn({
        ctx: ctx(tenantId),
        agentId: agentAudio,
        message: "e então?",
        threadId,
        forceAudio: true,
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer,
          ttsFetch,
        },
      });
    } finally {
      capture.stop();
    }
    expect(r.reply).toBe(reply);
    expect(call).toBe(2);
    expect(spoken).toEqual([reply]);
    const text = capture.lines.join("");
    expect(text).toContain('"status":400');
    expect(text).not.toContain(QUOTED);
    expect(text).not.toContain(MARK);
  });

  // NOTE: the operator hears what the customer hears, so the URL stays out of the speech here too,
  // and the reply itself keeps it.
  test("a URL is kept out of the playground's speech, and stays in the reply (#787)", async () => {
    const spoken: string[] = [];
    const ttsFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      if (typeof body.input === "string") spoken.push(body.input);
      return new Response(new ArrayBuffer(16), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as unknown as typeof fetch;
    const reply =
      "Você pode acompanhar seu pedido em https://x.com.br/pedidos/123 a qualquer momento";
    const model = new UsageReportingModel([reply, "falado"]);
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentAudio,
      message: "oi",
      forceAudio: true,
      base: appDb,
      deps: {
        makeModel: () => model as unknown as BaseChatModel,
        checkpointer: new MemorySaver(),
        ttsFetch,
      },
    });
    expect(r.reply).toBe(reply);
    expect(model.calls[1]).toContain("acompanhar seu pedido");
    expect(model.calls[1]).not.toContain("x.com.br");
    expect(spoken).toEqual(["falado"]);
  });

  test("a reply that only introduces its link gets no audio in the playground (#787)", async () => {
    const spoken: string[] = [];
    const ttsFetch = (async (_url: unknown, init?: RequestInit) => {
      spoken.push(String(init?.body ?? ""));
      return new Response(new ArrayBuffer(16), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as unknown as typeof fetch;
    const reply = "Segue o link: https://x.com.br/meus-ingressos";
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentAudio,
      message: "oi",
      forceAudio: true,
      base: appDb,
      deps: {
        makeModel: () =>
          new UsageReportingModel([reply]) as unknown as BaseChatModel,
        checkpointer: new MemorySaver(),
        ttsFetch,
      },
    });
    expect(r.reply).toBe(reply);
    expect(spoken).toEqual([]);
    expect(r.ttsMediaId).toBeUndefined();
  });

  // NOTE: the playground asks the same plan, so a reply built to be read goes as text there too
  // once the agent turned the switch on, and is spoken while it is off.
  test("a price table gets no audio in the playground once the agent sends such replies as text (#856)", async () => {
    const table =
      "Os valores ficam assim:\n- Cadeira: R$ 300,00\n- Bronze: R$ 550,00\n- Ouro: R$ 770,00";
    const turn = async () => {
      const spoken: string[] = [];
      const ttsFetch = (async (_url: unknown, init?: RequestInit) => {
        spoken.push(String(init?.body ?? ""));
        return new Response(new ArrayBuffer(16), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }) as unknown as typeof fetch;
      const r = await runPlaygroundTurn({
        ctx: ctx(tenantId),
        agentId: agentAudio,
        message: "oi",
        forceAudio: true,
        base: appDb,
        deps: {
          makeModel: () =>
            new UsageReportingModel([
              table,
              "falado",
            ]) as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
          ttsFetch,
        },
      });
      return { r, spoken };
    };
    const off = await turn();
    expect(off.spoken).toHaveLength(1);
    const agent = await suDb.agent.findUniqueOrThrow({
      where: { id: agentAudio },
      select: { settings: true },
    });
    const settings = agent.settings as {
      tts: Record<string, string | boolean>;
    };
    await suDb.agent.update({
      where: { id: agentAudio },
      data: {
        settings: { ...settings, tts: { ...settings.tts, textInstead: true } },
      },
    });
    try {
      const on = await turn();
      expect(on.r.reply).toBe(table);
      expect(on.spoken).toEqual([]);
      expect(on.r.ttsMediaId).toBeUndefined();
    } finally {
      await suDb.agent.update({
        where: { id: agentAudio },
        data: { settings },
      });
    }
  });

  // The playground asks production's plan, so its "answer in audio" switch tells the model the
  // same thing a customer's voice note does, and the model's choice of text is honoured the same.
  async function withAudioAgent(
    extra: Record<string, unknown>,
    fn: () => Promise<void>,
  ) {
    const agent = await suDb.agent.findUniqueOrThrow({
      where: { id: agentAudio },
      select: { settings: true },
    });
    const settings = agent.settings as { tts: Record<string, unknown> };
    await suDb.agent.update({
      where: { id: agentAudio },
      data: {
        settings: { ...settings, tts: { ...settings.tts, ...extra } } as never,
      },
    });
    try {
      await fn();
    } finally {
      await suDb.agent.update({
        where: { id: agentAudio },
        data: { settings: settings as never },
      });
    }
  }

  const okAudio = (spoken: string[]) =>
    (async (_url: unknown, init?: RequestInit) => {
      spoken.push(String(init?.body ?? ""));
      return new Response(new ArrayBuffer(16), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as unknown as typeof fetch;

  const systemOf = (messages: BaseMessage[]) =>
    messages
      .filter((m) => m.getType() === "system")
      .map((m) => String(m.content))
      .join("\n\n");

  test("a simulated audio turn tells the model, a plain one does not (#859)", async () => {
    await withAudioAgent(
      { spokenNotice: true, spokenNoticeText: "AVISO-859-PG" },
      async () => {
        const spoken: string[] = [];
        const audio = new ScriptedCaptureModel([
          { reply: "Custa R$ 10." },
          { reply: "Custa dez reais." },
        ]);
        const r = await runPlaygroundTurn({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          message: "quanto custa?",
          forceAudio: true,
          base: appDb,
          deps: {
            makeModel: () => audio as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
            ttsFetch: okAudio(spoken),
          },
        });
        expect(systemOf(audio.seen[0] ?? []).endsWith("AVISO-859-PG")).toBe(
          true,
        );
        expect(r.ttsMediaId).toBeDefined();
        const plain = new ScriptedCaptureModel([{ reply: "Custa R$ 10." }]);
        const r2 = await runPlaygroundTurn({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          message: "quanto custa?",
          base: appDb,
          deps: {
            makeModel: () => plain as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
            ttsFetch: okAudio(spoken),
          },
        });
        expect(systemOf(plain.seen[0] ?? [])).not.toContain("AVISO-859-PG");
        expect(r2.ttsMediaId).toBeUndefined();
      },
    );
  });

  // NOTE: production's follow-up (the nudge) is never offered reply_as_text, so the simulation must
  // not be either; for an agent with no other tool that extra tool would also keep `skip_reply`
  // bound and change the silence protocol.
  test("a simulated follow-up is not offered reply_as_text (#859)", async () => {
    await withAudioAgent(
      { mode: "mirror", textChoice: true, spokenNotice: true },
      async () => {
        const m = new ScriptedCaptureModel([{ reply: "Oi, ainda por aí?" }]);
        await runPlaygroundFollowup({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          base: appDb,
          deps: {
            makeModel: () => m as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
          },
        });
        expect(m.boundToolNames ?? []).not.toContain(REPLY_AS_TEXT_TOOL);
      },
    );
  });

  test("after the model chooses text in the playground, the next round is not told voice (#859)", async () => {
    await withAudioAgent(
      {
        mode: "mirror",
        spokenNotice: true,
        spokenNoticeText: "AVISO-859-PGR",
        textChoice: true,
      },
      async () => {
        const m = new ScriptedCaptureModel([
          { call: REPLY_AS_TEXT_TOOL },
          { reply: "A: 10" },
        ]);
        await runPlaygroundTurn({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          message: "preços?",
          forceAudio: true,
          base: appDb,
          deps: {
            makeModel: () => m as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
            ttsFetch: okAudio([]),
          },
        });
        expect(systemOf(m.seen[0] ?? [])).toContain("AVISO-859-PGR");
        expect(systemOf(m.seen[1] ?? [])).not.toContain("AVISO-859-PGR");
      },
    );
  });

  test("the model chooses text in a simulated audio turn: no synthesis, one line (#859)", async () => {
    await withAudioAgent(
      { mode: "mirror", spokenNotice: true, textChoice: true },
      async () => {
        const spoken: string[] = [];
        const table = "Preços:\n- A: R$ 10,00\n- B: R$ 20,00\nREPLY-859-PG";
        const m = new ScriptedCaptureModel([
          { call: REPLY_AS_TEXT_TOOL },
          { reply: table },
        ]);
        const r = await runPlaygroundTurn({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          message: "quais os preços?",
          forceAudio: true,
          base: appDb,
          deps: {
            makeModel: () => m as unknown as BaseChatModel,
            checkpointer: new MemorySaver(),
            ttsFetch: okAudio(spoken),
          },
        });
        expect(m.boundToolNames).toContain(REPLY_AS_TEXT_TOOL);
        expect(r.reply).toBe(table);
        expect(r.ttsMediaId).toBeUndefined();
        expect(spoken).toEqual([]);
        const lines = await flowLogRows(suDb, {
          orderBy: { id: "asc" },
          where: { tenantId, threadId: r.threadId },
        });
        expect(
          lines
            .filter((l) => l.stage === "tts")
            .map((l) => ({ source: l.source, detail: l.detail })),
        ).toEqual([
          { source: "playground", detail: { sentAsText: "model_choice" } },
        ]);
        expect(
          JSON.stringify(lines, (_k, v) =>
            typeof v === "bigint" ? String(v) : v,
          ),
        ).not.toContain("REPLY-859-PG");
        // The tool panel lists what the model is offered.
        const listed = await listPlaygroundTools({
          ctx: ctx(tenantId),
          agentId: agentAudio,
          base: appDb,
        });
        expect(listed.map((t) => t.name)).toContain(REPLY_AS_TEXT_TOOL);
      },
    );
  });

  // NOTE: the playground dates what the operator types with the instant it says it was written, so
  // a session shows the history the way a real turn would send it.
  test("the operator's message is kept with the instant it was written", async () => {
    const checkpointer = new MemorySaver();
    const before = Date.now();
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      base: appDb,
      deps: { makeModel: fakeModel, checkpointer },
    });
    const human = (await threadMessages(checkpointer, r.threadId)).find(
      (m) => m.getType() === "human",
    );
    const at = human ? stampedSentAt(human) : null;
    expect(at).not.toBeNull();
    // Truncated to the minute by the prompt clock the playground shares with the time variables.
    expect(at?.getTime() ?? 0).toBeGreaterThanOrEqual(before - 60_000);
    expect(at?.getTime() ?? 0).toBeLessThanOrEqual(Date.now());
  });

  test("a forged threadId (real conversation shape) is rejected → fresh thread", async () => {
    const forged = `${tenantId}:5:900`; // tenant:instance:conv — NOT a playground thread
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      threadId: forged,
      base: appDb,
      deps: deps(),
    });
    expect(r.threadId).not.toBe(forged);
    expect(r.threadId.startsWith(`${tenantId}:playground:${agentOk}:`)).toBe(
      true,
    );
  });

  test("a thread from a DIFFERENT agent is rejected → fresh thread", async () => {
    const otherAgentThread = `${tenantId}:playground:${agentDisabled}:abc`;
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentOk,
      message: "oi",
      threadId: otherAgentThread,
      base: appDb,
      deps: deps(),
    });
    expect(r.threadId).not.toBe(otherAgentThread);
    expect(r.threadId.startsWith(`${tenantId}:playground:${agentOk}:`)).toBe(
      true,
    );
  });

  test("works on a DISABLED agent (test before going live)", async () => {
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentDisabled,
      message: "oi",
      base: appDb,
      deps: deps(),
    });
    expect(r.reply).toBe(REPLY);
  });

  test("throws when the agent has no runnable model credential", async () => {
    await expect(
      runPlaygroundTurn({
        ctx: ctx(tenantId),
        agentId: agentNoKey,
        message: "oi",
        base: appDb,
        deps: deps(),
      }),
    ).rejects.toThrow();
  });

  test("a live draft override runs the draft model and never persists", async () => {
    // agentNoKey's SAVED model points at a missing credential; the draft override supplies a
    // working one, so the turn runs — proving the override replaces the saved config.
    const r = await runPlaygroundTurn({
      ctx: ctx(tenantId),
      agentId: agentNoKey,
      message: "oi",
      overrides: {
        systemPrompt: "draft prompt",
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: llmRef,
        },
      },
      base: appDb,
      deps: deps(),
    });
    expect(r.reply).toBe(REPLY);
    // Not persisted: the saved row is untouched (still the broken key + original prompt).
    const row = await suDb.agent.findUnique({
      where: { id: agentNoKey },
      select: { systemPrompt: true, modelConfig: true },
    });
    expect(row?.systemPrompt).toBe("x");
    expect(
      (row?.modelConfig as { credentialRef?: string } | undefined)
        ?.credentialRef,
    ).toBe("vault:999999999");
  });

  test("a follow-up returns the proactive reply (not silent) on a fenced thread", async () => {
    const r = await runPlaygroundFollowup({
      ctx: ctx(tenantId),
      agentId: agentOk,
      base: appDb,
      deps: deps(),
    });
    expect(r.reply).toBe(REPLY);
    expect(r.silent).toBe(false);
    expect(r.threadId.startsWith(`${tenantId}:playground:${agentOk}:`)).toBe(
      true,
    );
  });

  // NOTE: the removal belongs to the simulated FOLLOW-UP only. On a REACTIVE turn an agent granted
  // `skip_reply` alone is the operator's configuration (how it answers "ok" and "obrigado" with
  // silence), production keeps the tool there, and removing it would show an agent that cannot make
  // the decision they configured.
  test("an ordinary playground turn keeps a lone skip_reply", async () => {
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: agentOk,
        source: "NATIVE",
        enabledTools: [SKIP_REPLY_TOOL],
        knowledgeBaseIds: [],
      },
      select: { id: true },
    });
    const bound: string[][] = [];
    class ToolCapturingModel extends BaseChatModel {
      _llmType() {
        return "capturing";
      }
      override bindTools(tools: unknown) {
        bound.push((tools as { name: string }[]).map((t) => t.name));
        return this;
      }
      async _generate(): Promise<ChatResult> {
        return {
          generations: [{ text: REPLY, message: new AIMessage(REPLY) }],
        };
      }
    }
    try {
      await runPlaygroundTurn({
        ctx: ctx(tenantId),
        agentId: agentOk,
        message: "ok",
        base: appDb,
        deps: {
          makeModel: () => new ToolCapturingModel({}),
          checkpointer: new MemorySaver(),
        },
      });
      expect(bound).not.toEqual([]);
      expect(bound[0]).toEqual([SKIP_REPLY_TOOL]);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
    }
  });

  // NOTE: an agent that can bind no tool is told to say nothing with the token, and emptying the
  // REPLY does not empty the THREAD: on a multi-turn session the next simulated turn would read the
  // token back as a sentence the customer was told, which production does not do.
  test("a silent simulated follow-up leaves its token out of the thread", async () => {
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: agentOk,
        source: "NATIVE",
        enabledTools: [],
        knowledgeBaseIds: [],
      },
      select: { id: true },
    });
    const checkpointer = new MemorySaver();
    try {
      const r = await runPlaygroundFollowup({
        ctx: ctx(tenantId),
        agentId: agentOk,
        base: appDb,
        deps: {
          makeModel: () =>
            new FakeListChatModel({ responses: [FOLLOWUP_SKIP_SENTINEL] }),
          checkpointer,
        },
      });
      expect(r.silent).toBe(true);
      const after = await threadMessages(checkpointer, r.threadId);
      // The ASSISTANT turn whose whole content is the token — the one a later turn imitates — is
      // gone.
      expect(after.filter((m) => m.getType() === "ai")).toEqual([]);
      // The directive stays, and that is the reactive plan's shape rather than a judgement about it:
      // `nudgeMessage` stamps a conversation id and this path has none, so the proactive plan finds
      // no marker to cut at. It is a human-role instruction, not an assistant turn to copy, and it
      // already survives every simulated follow-up.
      expect(after.filter((m) => m.getType() === "human")).toHaveLength(1);
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
    }
  });

  // NOTE: the scope, pinned exactly as production pins it: a follow-up that produced no text at all
  // leaves nothing to be read as something said, so it pays no round trip and its turn stands. The
  // two paths agreeing on this is the playground's whole claim.
  test("a simulated follow-up that wrote nothing is not rolled back", async () => {
    const checkpointer = new MemorySaver();
    const r = await runPlaygroundFollowup({
      ctx: ctx(tenantId),
      agentId: agentOk,
      base: appDb,
      deps: {
        makeModel: () => new FakeListChatModel({ responses: [""] }),
        checkpointer,
      },
    });
    expect(r.silent).toBe(true);
    const after = await threadMessages(checkpointer, r.threadId);
    expect(after.filter((m) => m.getType() === "ai")).toHaveLength(1);
  });

  // The preview follows production's closing-step rule: a sequence whose only step is an empty closer
  // reaches no model, and says what the step does instead.
  test("a simulated follow-up whose only step is an empty closer reaches no model", async () => {
    let calls = 0;
    const r = await runPlaygroundFollowup({
      ctx: ctx(tenantId),
      agentId: agentOk,
      base: appDb,
      overrides: {
        settings: {
          followUp: {
            enabled: true,
            steps: [
              {
                delayValue: 1,
                delayUnit: "hours",
                instructions: "  ",
                resolve: true,
              },
            ],
          },
        },
      },
      deps: {
        makeModel: () => {
          calls++;
          return fakeModel();
        },
        checkpointer: new MemorySaver(),
      },
    });
    expect(calls).toBe(0);
    expect(r).toMatchObject({ reply: "", closesOnly: true, silent: false });
  });

  test("a simulated follow-up previews the first step when the empty closer comes after it", async () => {
    const r = await runPlaygroundFollowup({
      ctx: ctx(tenantId),
      agentId: agentOk,
      base: appDb,
      overrides: {
        settings: {
          followUp: {
            enabled: true,
            steps: [
              { delayValue: 1, delayUnit: "hours", instructions: "" },
              {
                delayValue: 1,
                delayUnit: "hours",
                instructions: "",
                resolve: true,
              },
            ],
          },
        },
      },
      deps: { makeModel: fakeModel, checkpointer: new MemorySaver() },
    });
    expect(r).toMatchObject({ reply: REPLY, closesOnly: false });
  });

  // Positive control: a follow-up that really answered keeps its turn, or the assertion above would
  // pass on a rollback that eats every simulated follow-up.
  test("a simulated follow-up that answered keeps its turn in the thread", async () => {
    const checkpointer = new MemorySaver();
    const r = await runPlaygroundFollowup({
      ctx: ctx(tenantId),
      agentId: agentOk,
      base: appDb,
      deps: { makeModel: fakeModel, checkpointer },
    });
    expect(r.reply).toBe(REPLY);
    const after = await threadMessages(checkpointer, r.threadId);
    expect(after.map((m) => String(m.content))).toContain(REPLY);
  });

  // NOTE: the WIRING of the same rule production applies (`tests/graph/silence.test.ts` proves
  // the rule). A source that yields nothing leaves the granted channel as the WHOLE toolset, and
  // binding one lone schema at an endpoint that refuses them costs the entire follow-up. This model
  // IS such an endpoint: `bindTools` throws.
  test("a tool-less agent's simulated follow-up binds nothing either", async () => {
    const grant = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: agentOk,
        source: "NATIVE",
        enabledTools: [],
        knowledgeBaseIds: [],
      },
      select: { id: true },
    });
    let bound = 0;
    class SchemaRefusingModel extends BaseChatModel {
      _llmType() {
        return "schema-refusing";
      }
      override bindTools(_tools: unknown): never {
        bound++;
        throw new Error("400 this endpoint does not support function calling");
      }
      async _generate(): Promise<ChatResult> {
        return {
          generations: [
            {
              text: FOLLOWUP_SKIP_SENTINEL,
              message: new AIMessage(FOLLOWUP_SKIP_SENTINEL),
            },
          ],
        };
      }
    }
    try {
      const r = await runPlaygroundFollowup({
        ctx: ctx(tenantId),
        agentId: agentOk,
        base: appDb,
        deps: {
          makeModel: () => new SchemaRefusingModel({}),
          checkpointer: new MemorySaver(),
        },
      });
      expect(bound).toBe(0);
      expect(r.silent).toBe(true);
      expect(r.reply).toBe("");
    } finally {
      await suDb.agentToolSelection.delete({ where: { id: grant.id } });
    }
  });

  test("listPlaygroundTools classifies native/utility/http/rag and marks simulated", async () => {
    const tools = await listPlaygroundTools({
      ctx: ctx(tenantId),
      agentId: agentTools,
      base: appDb,
    });
    const byName = new Map(tools.map((tl) => [tl.name, tl]));
    // Conversation native → auto-simulated.
    expect(byName.get("handoff_to_human")).toMatchObject({
      category: "native",
      simulated: true,
    });
    // Utility native → runs real.
    expect(byName.get("calculator")).toMatchObject({
      category: "utility",
      simulated: false,
    });
    // Custom HTTP tool.
    expect(byName.get("get_weather")).toMatchObject({
      category: "http",
      simulated: false,
    });
    // RAG search tool.
    expect(byName.get("search_knowledge")).toMatchObject({
      category: "knowledge",
      simulated: false,
    });
    // The native allowlist excluded the other conversation tools.
    expect(byName.has("resolve_conversation")).toBe(false);
  });

  test("listPlaygroundTools throws when the agent has no runnable model", async () => {
    await expect(
      listPlaygroundTools({
        ctx: ctx(tenantId),
        agentId: agentNoKey,
        base: appDb,
      }),
    ).rejects.toThrow();
  });

  test("promptVars override flows into the interpolated system prompt", async () => {
    const loaded = await runScopedOn(appDb, ctx(tenantId), (db) =>
      loadAgentConfig(
        db,
        {
          tenantId,
          instanceId: 0n,
          conversationId: 0,
          agentId: agentOk,
          threadId: `${tenantId}:playground:${agentOk}:t`,
        },
        {
          overrides: {
            systemPrompt: "Olá {{nome_contato}} da {{nome_empresa}}",
            promptVars: { nome_contato: "Maria", nome_empresa: "Acme" },
          },
        },
      ),
    );
    expect(loaded?.systemPrompt).toContain("Maria");
    expect(loaded?.systemPrompt).toContain("Acme");
  });

  test("promptNow override drives the time variables (in the agent timezone)", async () => {
    const loaded = await runScopedOn(appDb, ctx(tenantId), (db) =>
      loadAgentConfig(
        db,
        {
          tenantId,
          instanceId: 0n,
          conversationId: 0,
          agentId: agentOk,
          threadId: `${tenantId}:playground:${agentOk}:t`,
        },
        {
          overrides: {
            systemPrompt: "Agora são {{hora_atual}} de {{data_atual}}",
            // Wall-clock in the agent's tz (default America/Sao_Paulo, fixed UTC-3): the time
            // variables must read back exactly this, regardless of the host's timezone.
            promptNow: "2026-03-10T23:00",
          },
        },
      ),
    );
    expect(loaded?.systemPrompt).toContain("23:00");
    expect(loaded?.systemPrompt).toContain("10/03/2026");
  });

  // The inbox ends an observation once its writes leave nothing to call, and goes on while one is
  // left. A playground that always answered showed the operator a turn the inbox never runs.
  for (const [mode, natives, calls] of [
    ["monitoring", ["set_conversation_priority"], 1],
    ["monitoring", ["set_conversation_priority", "private_note"], 2],
    // Not offered to an observer, so not something left to call.
    ["monitoring", ["set_conversation_priority", "react_to_message"], 1],
    ["production", ["set_conversation_priority"], 2],
  ] as const) {
    test(`a ${mode} agent with ${natives.join(" and ")} calls the model ${calls} time(s)`, async () => {
      const { id } = await suDb.agent.create({
        data: {
          tenantId,
          name: "Observer",
          systemPrompt: "x",
          mode,
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: llmRef,
          },
        },
      });
      await suDb.agentToolSelection.create({
        data: {
          tenantId,
          agentId: id,
          source: "NATIVE",
          enabledTools: [...natives],
          knowledgeBaseIds: [],
        },
      });
      const model = new ScriptedCaptureModel([
        { call: "set_conversation_priority", args: { priority: "urgent" } },
        { reply: "pronto" },
      ]);
      const r = await runPlaygroundTurn({
        ctx: ctx(tenantId),
        agentId: id,
        message: "cobraram duas vezes",
        base: appDb,
        deps: {
          makeModel: () => model as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
      });
      expect(model.seen).toHaveLength(calls);
      expect(r.reply).toBe(calls === 1 ? "" : "pronto");
      const listed = await listPlaygroundTools({
        ctx: ctx(tenantId),
        agentId: id,
        base: appDb,
      });
      expect(listed.map((t) => t.name).sort()).toEqual(
        [...(model.boundToolNames ?? [])].sort(),
      );
      if (mode === "production") return;
      // The simulated follow-up is written for a customer, whatever the agent's mode.
      const followup = await runPlaygroundFollowup({
        ctx: ctx(tenantId),
        agentId: id,
        base: appDb,
        deps: {
          makeModel: () =>
            new ScriptedCaptureModel([
              { call: "set_conversation_priority", args: { priority: "high" } },
              { reply: "Oi, tudo certo?" },
            ]) as unknown as BaseChatModel,
          checkpointer: new MemorySaver(),
        },
      });
      expect(followup.reply).toBe("Oi, tudo certo?");
    });
  }
});

describe("runPlaygroundAudioTurn guards", () => {
  // The size/type guards run before any DB or STT call, so a fake File exercises them with no DB.
  const fakeFile = (size: number, type: string) =>
    ({ size, type }) as unknown as File;

  test("rejects an oversized audio file", async () => {
    await expect(
      runPlaygroundAudioTurn({
        ctx: ctx(1n),
        agentId: 1n,
        file: fakeFile(30 * 1024 * 1024, "audio/webm"),
      }),
    ).rejects.toMatchObject({
      statusCode: 413,
      translationKey: "errors.audioTooLarge",
    });
  });

  test("rejects a non-audio mime type", async () => {
    await expect(
      runPlaygroundAudioTurn({
        ctx: ctx(1n),
        agentId: 1n,
        file: fakeFile(1000, "image/png"),
      }),
    ).rejects.toMatchObject({
      statusCode: 415,
      translationKey: "errors.unsupportedAudioType",
    });
  });
});

describe("toPlaygroundInvokeError", () => {
  test("extracts the provider's embedded message from a wrapped HTTP body", () => {
    const e = new Error(
      '404 {"type":"error","error":{"type":"not_found_error","message":"model: gpt-5.4-mini"},"request_id":"req_x"}\n\nTroubleshooting URL: https://docs.langchain.com/...',
    );
    const err = toPlaygroundInvokeError(e);
    expect(err.statusCode).toBe(502);
    expect(err.message).toBe("model invocation failed: model: gpt-5.4-mini");
  });

  test("falls back to the first line when no embedded message exists", () => {
    const e = new Error("connect ECONNREFUSED 127.0.0.1:11434\nstack...");
    const err = toPlaygroundInvokeError(e);
    expect(err.message).toBe(
      "model invocation failed: connect ECONNREFUSED 127.0.0.1:11434",
    );
  });

  test("caps oversized details and handles non-Error values", () => {
    const err = toPlaygroundInvokeError("x".repeat(1000));
    expect(err.message.length).toBeLessThanOrEqual(
      "model invocation failed: ".length + 300,
    );
  });
});
