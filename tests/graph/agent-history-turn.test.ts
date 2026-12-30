import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import {
  conversationStamp,
  OTHER_AGENT_ACTED_NOTE,
  OTHER_AGENT_UNTOLD_NOTE,
  UNDELIVERED_REPLY_NOTE,
} from "@/graph/markers";
import type { AgentNudge } from "@/graph/nudge";
import {
  agentSwitch,
  type Conversation,
  type ProviderKey,
  type Request,
  type ScriptStep,
} from "../utils/agent-switch";

// What each agent of an inbox receives of a history two agents wrote, read off the HTTP body of the
// real adapter: the other agent's words stay, its calls, results and reasoning do not, and nothing of
// that is written to the thread.

const h = await agentSwitch("agent-history");

const PROVIDERS: ProviderKey[] = [
  "openai",
  "openai-responses",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "openai-compatible",
];

type Item = Record<string, unknown>;

// The conversation of a request, provider by provider, as a flat list: who speaks, the text, and the
// ids of the calls made and answered.
interface Entry {
  who: "user" | "assistant" | "call" | "result" | "reasoning";
  text: string;
  id?: string;
}

function entriesOf(r: Request): Entry[] {
  const out: Entry[] = [];
  const said = (role: unknown, text: unknown) => {
    if (role === "system" || role === "developer") return;
    out.push({
      who: role === "user" ? "user" : "assistant",
      text: String(text),
    });
  };
  if (Array.isArray(r.body.contents)) {
    let n = 0;
    let answered = 0;
    for (const c of r.body.contents as Item[]) {
      for (const p of c.parts as Item[]) {
        if (p.functionCall)
          out.push({ who: "call", text: "", id: String(n++) });
        else if (p.functionResponse)
          out.push({ who: "result", text: "", id: String(answered++) });
        else if (p.thought)
          out.push({ who: "reasoning", text: String(p.text) });
        else said(c.role === "model" ? "assistant" : c.role, p.text);
      }
    }
    return out;
  }
  if (Array.isArray(r.body.input)) {
    for (const i of r.body.input as Item[]) {
      if (i.type === "function_call")
        out.push({ who: "call", text: "", id: String(i.call_id) });
      else if (i.type === "function_call_output")
        out.push({ who: "result", text: "", id: String(i.call_id) });
      else if (i.type === "reasoning") out.push({ who: "reasoning", text: "" });
      else
        said(
          i.role,
          typeof i.content === "string"
            ? i.content
            : (i.content as Item[]).map((p) => p.text).join(""),
        );
    }
    return out;
  }
  for (const m of r.body.messages as Item[]) {
    if (m.role === "tool") {
      out.push({ who: "result", text: "", id: String(m.tool_call_id) });
      continue;
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content as Item[]) {
        if (b.type === "tool_use")
          out.push({ who: "call", text: "", id: String(b.id) });
        else if (b.type === "tool_result")
          out.push({ who: "result", text: "", id: String(b.tool_use_id) });
        else if (b.type === "thinking")
          out.push({ who: "reasoning", text: String(b.thinking) });
        else said(m.role, b.text);
      }
    } else if (m.content) said(m.role, m.content);
    for (const c of (m.tool_calls as Item[]) ?? [])
      out.push({ who: "call", text: "", id: String(c.id) });
  }
  return out;
}

// What every provider asks of a history: it opens on the user, each call has its one result and each
// result its call, no text is blank, no reasoning is left with nothing after it, and it ends on what
// has to be answered.
function expectAccepted(r: Request) {
  const entries = entriesOf(r);
  expect(entries[0]?.who).toBe("user");
  expect(["user", "result"]).toContain(entries.at(-1)?.who as string);
  const ids = (who: Entry["who"]) =>
    entries.filter((e) => e.who === who).map((e) => e.id);
  expect(ids("result").sort()).toEqual(ids("call").sort());
  for (const [i, e] of entries.entries()) {
    if (e.who === "user" || e.who === "assistant")
      expect(e.text.trim()).not.toBe("");
    if (e.who === "reasoning")
      expect(["assistant", "call"]).toContain(entries[i + 1]?.who as string);
  }
  // None of our own metadata travels.
  expect(r.raw).not.toContain("fazerAgent");
}

const texts = (r: Request) => entriesOf(r).map((e) => e.text);
const request = (r: { requests: Request[] }, i = 0): Request => {
  const found = r.requests.at(i);
  if (!found) throw new Error("the model was not asked");
  return found;
};

// One turn of A with text beside parallel calls, then a second round with a call alone.
const actsAsA = {
  agent: "A" as const,
  id: 1,
  text: "quero marcar",
  script: [
    {
      text: "Vou verificar a agenda.",
      thinking: "PENSO-A",
      calls: [
        { name: "consulta", args: { q: "secreto-a1" } },
        { name: "private_note", args: { content: "NOTA-A" } },
      ],
    },
    {
      thinking: "PENSO-A2",
      calls: [{ name: "consulta", args: { q: "secreto-a2" } }],
    },
    { text: "Marcado para terça." },
  ],
};

const OF_A = ["secreto-a1", "secreto-a2", "NOTA-A", "PENSO-A", "PROMPT-A"];

function expectNothingOfA(r: Request) {
  for (const s of OF_A) expect(r.raw).not.toContain(s);
}

let nextId = 5_000;
async function talk(): Promise<Conversation> {
  return h.conversation(nextId++);
}

const FOLLOWUP: AgentNudge = {
  source: "followup",
  kind: "inactivity",
  summary: "the customer has been inactive for about 60 minutes",
};

// The thread's messages without what a rewrite may legitimately renew.
const shape = (messages: BaseMessage[]) =>
  messages.map((m) => [
    m.id,
    m.getType(),
    JSON.stringify(m.content),
    ((m as AIMessage).tool_calls ?? []).map((c) => c.id),
  ]);

describe.skipIf(!h.up)("the history each agent of an inbox receives", () => {
  beforeAll(h.setUp);
  afterAll(h.tearDown);

  for (const provider of PROVIDERS) {
    test(`${provider}: the second agent reads the words and none of the calls, and the first finds its own again`, async () => {
      await h.configure("A", provider);
      await h.configure("B", provider);
      const c = await talk();
      expect((await c.turn(actsAsA)).out).toBe("posted");
      const afterA = shape(await c.stored());

      const b = await c.turn({
        agent: "B",
        id: 2,
        text: "e o endereço?",
        script: [
          {
            text: "Um instante.",
            thinking: "PENSO-B",
            calls: [{ name: "consulta", args: { q: "secreto-b" } }],
          },
          { text: "Rua Um." },
        ],
      });
      expect(b.out).toBe("posted");
      for (const r of b.requests) {
        expectAccepted(r);
        expectNothingOfA(r);
      }
      expect(texts(request(b))).toEqual([
        "quero marcar",
        "Vou verificar a agenda.",
        "Marcado para terça.",
        "e o endereço?",
      ]);
      // Its own call of this turn is in front of it.
      expect(request(b, 1).raw).toContain("RES-secreto-b");
      expect(shape(await c.stored()).slice(0, afterA.length)).toEqual(afterA);

      const back = await c.turn({
        agent: "A",
        id: 3,
        text: "obrigado",
        script: [{ text: "Até terça." }],
      });
      expect(back.out).toBe("posted");
      const r = request(back);
      expectAccepted(r);
      expect(r.raw).toContain("RES-secreto-a1");
      expect(r.raw).toContain("RES-secreto-a2");
      expect(r.raw).toContain("NOTA-A");
      expect(r.raw).toContain("Um instante.");
      expect(r.raw).toContain("Rua Um.");
      expect(r.raw).not.toContain("secreto-b");
      expect(r.raw).not.toContain("PENSO-B");
    });
  }

  for (const [a, b] of [
    ["anthropic", "openai-responses"],
    ["openai-responses", "google"],
    ["google", "anthropic"],
    ["openai-responses", "openai"],
    ["deepseek", "anthropic"],
  ] as [ProviderKey, ProviderKey][]) {
    test(`from ${a} to ${b} the request stays one the provider accepts`, async () => {
      await h.configure("A", a);
      await h.configure("B", b);
      const c = await talk();
      await c.turn(actsAsA);
      const out = await c.turn({
        agent: "B",
        id: 2,
        text: "e o endereço?",
        script: [{ text: "Rua Um." }],
      });
      expect(out.out).toBe("posted");
      expectAccepted(request(out));
      expectNothingOfA(request(out));
      const back = await c.turn({
        agent: "A",
        id: 3,
        text: "obrigado",
        script: [{ text: "Até." }],
      });
      expectAccepted(request(back));
      expect(request(back).raw).toContain("RES-secreto-a1");
    });
  }

  test("every message an agent writes carries that agent, and the customer's carry none", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai");
    const c = await talk();
    await c.turn(actsAsA);
    await c.turn({
      agent: "B",
      id: 2,
      text: "e o endereço?",
      script: [
        { calls: [{ name: "consulta", args: { q: "b" } }] },
        { text: "Rua Um." },
      ],
    });
    await c.nudge({
      agent: "A",
      nudge: FOLLOWUP,
      script: [
        { calls: [{ name: "private_note", args: { content: "n" } }] },
        { text: "Tudo certo?" },
      ],
    });
    const A = String(h.agentId("A"));
    const B = String(h.agentId("B"));
    const by = (await c.stored()).map((m) => [
      m.getType(),
      m.additional_kwargs.fazerAgentId ?? null,
    ]);
    expect(by).toEqual([
      ["human", null],
      ["ai", A],
      ["tool", A],
      ["tool", A],
      ["ai", A],
      ["tool", A],
      ["ai", A],
      ["human", null],
      ["ai", B],
      ["tool", B],
      ["ai", B],
      ["human", null],
      ["ai", A],
      ["tool", A],
      ["ai", A],
    ]);
  });

  test("a turn keeps the agent it started with when the inbox changes agent while it runs", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai");
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "oi",
      script: [
        {
          calls: [{ name: "consulta", args: { q: "a" } }],
          before: () => h.bind("B"),
        },
        { text: "Olá." },
      ],
    });
    const A = String(h.agentId("A"));
    const written = (await c.stored()).filter((m) => m.getType() !== "human");
    expect(written.length).toBeGreaterThan(1);
    for (const m of written) expect(m.additional_kwargs.fazerAgentId).toBe(A);
  });

  for (const provider of [
    "openai",
    "openai-responses",
    "anthropic",
    "google",
    "deepseek",
  ] as ProviderKey[]) {
    for (const first of [true, false]) {
      test(`${provider}: a turn that failed after its tool and is redone by another agent ends on the customer's message${first ? ", on the first message of the thread" : ""}`, async () => {
        await h.configure("A", provider);
        await h.configure("B", provider);
        const c = await talk();
        if (!first)
          await c.turn({
            agent: "A",
            id: 1,
            text: "oi",
            script: [{ text: "Olá." }],
          });
        const failed = await c.turn({
          agent: "A",
          id: 10,
          text: "quero marcar",
          script: [
            {
              text: "Vou verificar a agenda.",
              thinking: "PENSO-A",
              calls: [{ name: "consulta", args: { q: "secreto-a1" } }],
            },
            { fail: true },
          ],
        });
        expect(failed.out).toBeInstanceOf(Error);
        const before = shape(await c.stored());

        const b = await c.turn({
          agent: "B",
          id: 10,
          text: "quero marcar",
          script: [
            { calls: [{ name: "consulta", args: { q: "secreto-b" } }] },
            { text: "Marcado." },
          ],
        });
        expect(b.out).toBe("posted");
        for (const r of b.requests) {
          expectAccepted(r);
          expectNothingOfA(r);
          expect(
            texts(r).filter((t) => t.trim().endsWith("quero marcar")),
          ).toHaveLength(1);
          // What A wrote is still there.
          expect(r.raw).toContain("Vou verificar a agenda.");
        }
        expect(entriesOf(request(b)).at(-1)).toEqual({
          who: "user",
          text: "quero marcar",
        });
        // The second round only adds to the first: the start of the request does not move.
        const [one, two] = b.requests.map(entriesOf) as [Entry[], Entry[]];
        expect(two.slice(0, one.length)).toEqual(one);
        expect(shape(await c.stored()).slice(0, before.length)).toEqual(before);

        const back = await c.turn({
          agent: "A",
          id: 11,
          text: "obrigado",
          script: [{ text: "Até." }],
        });
        expectAccepted(request(back));
        expect(request(back).raw).toContain("RES-secreto-a1");
      });
    }
  }

  test("an agent that ends with nothing written does not send what another wrote in the failed attempt", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai");
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "quero marcar",
      script: [
        {
          text: "RASCUNHO-DE-A",
          calls: [{ name: "consulta", args: { q: "x" } }],
        },
        { fail: true },
      ],
    });
    await c.turn({
      agent: "B",
      id: 1,
      text: "quero marcar",
      script: [
        { calls: [{ name: "consulta", args: { q: "y" } }] },
        { text: "" },
        { text: "" },
      ],
    });
    expect(c.sent.join("\n")).not.toContain("RASCUNHO-DE-A");
  });

  // A chose to hand the conversation over beside a call, then its attempt failed.
  const LEFT_BY_A: ScriptStep[] = [
    {
      calls: [
        { name: "skip_reply", args: { reason: "needs_human" } },
        { name: "consulta", args: { q: "secreto-a1" } },
      ],
    },
    { fail: true },
  ];

  for (const via of ["turn", "follow-up"] as const)
    test(`the notes another agent's model hid are not logged as this one's (${via})`, async () => {
      await h.configure("A", "anthropic");
      await h.configure("B", "openai");
      const c = await talk();
      const run = (agent: "A" | "B", script: ScriptStep[]) =>
        via === "turn"
          ? c.turn({ agent, id: 1, text: "marca", script })
          : c.nudge({ agent, nudge: FOLLOWUP, runKey: "job:1", script });
      await run("A", [
        {
          thinking: "NOTA-DE-A",
          calls: [{ name: "consulta", args: { q: "x" } }],
        },
        { fail: true },
      ]);
      await run("B", [{ text: "Pronto." }]);
      expect(c.sent.join()).toContain("Pronto.");
      const details = await c.generateDetails();
      expect(details.filter((d) => "hiddenNotes" in d)).toEqual([]);
    });

  test("a reply recovered and then replaced by the operator's endpoint leaves the thread as sent, and the endpoint is told of no call of another agent", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai", {
      guardrails: {
        enabled: true,
        provider: "openai",
        model: "gpt-5.4-mini",
        credentialRef: h.keyRef(),
        input: { enabled: false },
        output: {
          enabled: true,
          action: "template",
          templateMessage: "MODELO-DO-OPERADOR",
          checks: {
            toxicity: false,
            unsafeContent: false,
            competitorMentions: false,
            promptAdherence: false,
          },
        },
        external: {
          url: "https://check.example.com/hook",
          credentialRef: h.keyRef(),
        },
      },
    });
    const c = await talk();
    await c.turn({ agent: "A", id: 1, text: "marca", script: LEFT_BY_A });
    const asked: string[] = [];
    await c.turn({
      agent: "B",
      id: 1,
      text: "marca",
      script: [
        {
          text: "RASCUNHO-DE-B",
          calls: [{ name: "consulta", args: { q: "b" } }],
        },
        { text: "" },
        { text: "" },
      ],
      externalCheck: {
        assertSafe: async (u: string) => new URL(u),
        fetchImpl: (async (_u: string, init: RequestInit) => {
          asked.push(String(init.body));
          const { candidateId } = JSON.parse(String(init.body));
          return Response.json({ decision: "block", candidateId });
        }) as unknown as typeof fetch,
      },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("RASCUNHO-DE-B");
    expect(asked[0]).toContain("consulta");
    expect(asked[0]).not.toMatch(/skip_reply|secreto-a1/);
    expect(c.sent).toEqual(["MODELO-DO-OPERADOR"]);
    const stored = JSON.stringify(await c.stored());
    expect(stored).toContain("MODELO-DO-OPERADOR");
    expect(stored).not.toContain("RASCUNHO-DE-B");
  });

  for (const runKey of ["job:1", undefined]) {
    test(`a follow-up another agent takes over ends on its directive, once (${runKey ? "same" : "new"} input)`, async () => {
      await h.configure("A", "openai");
      await h.configure("B", "anthropic");
      const c = await talk();
      await c.turn({
        agent: "A",
        id: 1,
        text: "oi",
        script: [{ text: "Olá." }],
      });
      const failed = await c.nudge({
        agent: "A",
        nudge: FOLLOWUP,
        ...(runKey ? { runKey } : {}),
        script: [
          {
            text: "Vou conferir.",
            calls: [{ name: "consulta", args: { q: "secreto-a1" } }],
          },
          { fail: true },
        ],
      });
      expect(failed.out).toBeInstanceOf(Error);
      const b = await c.nudge({
        agent: "B",
        nudge: FOLLOWUP,
        ...(runKey ? { runKey } : {}),
        script: [{ text: "Ainda precisa de ajuda?" }],
      });
      expect(b.out).toBe("messaged");
      const r = request(b);
      expectAccepted(r);
      expectNothingOfA(r);
      const said = texts(r);
      expect(said.at(-1)).toContain("inactive for about 60 minutes");
      expect(
        said.filter((t) => t.includes("inactive for about 60 minutes")),
      ).toHaveLength(1);
      expect(r.raw).toContain("Vou conferir.");
    });
  }

  test("the note about an undelivered reply names the actions to who took them and stands alone to who did not", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai");
    const c = await talk();
    const lost = await c.turn({
      agent: "A",
      id: 1,
      text: "quero marcar",
      newer: { id: 2, content: "deixa" },
      script: [
        { calls: [{ name: "private_note", args: { content: "NOTA-A" } }] },
        { text: "Marcado." },
      ],
    });
    expect(lost.out).toBe("superseded");
    const b = await c.turn({
      agent: "B",
      id: 2,
      text: "deixa",
      script: [{ text: "Certo." }],
    });
    expectAccepted(request(b));
    expectNothingOfA(request(b));
    const [, note] = texts(request(b));
    expect(note).toContain("outro agente");
    expect(note).toContain("não chegou ao cliente");
    expect(note).not.toContain("ações acima");

    const back = await c.turn({
      agent: "A",
      id: 3,
      text: "ok",
      script: [{ text: "Certo." }],
    });
    expect(texts(request(back))).toContain(UNDELIVERED_REPLY_NOTE);
    expect(
      (await c.stored()).filter((m) => m.content === UNDELIVERED_REPLY_NOTE),
    ).toHaveLength(1);
  });

  test("messages with no agent on them are the inbox agent's: it reads them whole", async () => {
    await h.configure("B", "openai");
    const c = await talk();
    await c.write([
      new HumanMessage({
        id: "h1",
        content: "oi",
        additional_kwargs: conversationStamp(nextId - 1),
      }),
      new AIMessage({
        id: "a1",
        content: "Vou ver.",
        tool_calls: [{ id: "old_1", name: "consulta", args: { q: "antigo" } }],
      }),
      new ToolMessage({
        id: "t1",
        tool_call_id: "old_1",
        name: "consulta",
        content: "RES-antigo",
      }),
      new AIMessage({ id: "a2", content: "Pronto." }),
    ]);
    const b = await c.turn({
      agent: "B",
      id: 2,
      text: "obrigado",
      script: [{ text: "De nada." }],
    });
    expectAccepted(request(b));
    expect(request(b).raw).toContain("RES-antigo");
    // Reading them does not claim them.
    const old = (await c.stored()).slice(0, 4);
    for (const m of old)
      expect(m.additional_kwargs.fazerAgentId).toBeUndefined();
  });

  test("a call left with no result by one agent is taken out once, and its answered sibling waits for that agent", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai");
    const c = await talk();
    const by = { fazerAgentId: String(h.agentId("A")) };
    await c.write([
      new HumanMessage({ id: "h1", content: "oi" }),
      new AIMessage({
        id: "a1",
        content: "",
        additional_kwargs: by,
        tool_calls: [
          { id: "c1", name: "consulta", args: { q: "secreto-a1" } },
          { id: "c2", name: "consulta", args: { q: "secreto-a2" } },
        ],
      }),
      new ToolMessage({
        id: "t1",
        tool_call_id: "c1",
        name: "consulta",
        content: "RES-secreto-a1",
        additional_kwargs: by,
      }),
    ]);
    const b = await c.turn({
      agent: "B",
      id: 2,
      text: "e aí?",
      script: [{ text: "Olá." }],
    });
    expectAccepted(request(b));
    expectNothingOfA(request(b));
    const back = await c.turn({
      agent: "A",
      id: 3,
      text: "ok",
      script: [{ text: "Olá de novo." }],
    });
    expectAccepted(request(back));
    expect(request(back).raw).toContain("RES-secreto-a1");
    expect(request(back).raw).not.toContain("secreto-a2");
    expect(
      (await c.stored()).find((m) => m.id === "a1")?.additional_kwargs
        .fazerAgentId,
    ).toBe(by.fazerAgentId);
  });

  test("the history limit counts what the agent receives", async () => {
    await h.configure("A", "openai");
    await h.configure("B", "openai", { limits: { maxHistoryTokens: 2_000 } });
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "PRIMEIRA-PERGUNTA",
      script: [
        {
          calls: [
            {
              name: "private_note",
              args: { content: "palavra ".repeat(3000) },
            },
          ],
        },
        { text: "Anotado." },
      ],
    });
    const b = await c.turn({
      agent: "B",
      id: 2,
      text: "e agora?",
      script: [{ text: "Agora sim." }],
    });
    expect(texts(request(b))).toEqual([
      "PRIMEIRA-PERGUNTA",
      "Anotado.",
      "e agora?",
    ]);
    expect(
      (await c.generateDetails()).filter((d) => "historyDropped" in d),
    ).toEqual([]);

    // Over the limit on what it does receive, the counts are of that history.
    await c.turn({
      agent: "B",
      id: 3,
      text: "conte tudo",
      script: [{ text: "palavra ".repeat(2100) }],
    });
    const last = await c.turn({
      agent: "B",
      id: 4,
      text: "fim",
      script: [{ text: "Fim." }],
    });
    const kept = entriesOf(request(last)).length;
    const trim = (await c.generateDetails())
      .filter((d) => "historyDropped" in d)
      .at(-1);
    expect(trim?.historyKept).toBe(kept);
    // Seven messages before the last reply, with none of A's call or its result among them.
    expect(trim?.historyDropped).toBe(7 - kept);
  });

  // Every way a turn of A ends after an action with the customer told nothing, and B answering next
  // with room in its history for its own steps alone.
  const acts: ScriptStep = {
    calls: [{ name: "consulta", args: { q: "secreto-a1" } }],
  };
  for (const [name, script, id, note] of [
    ["failed, and B redoes it", [acts, { fail: true }], 1, "untold"],
    [
      "failed, and the customer wrote again",
      [acts, { fail: true }],
      2,
      "untold",
    ],
    [
      "finished with nothing written",
      [acts, { text: "" }, { text: "" }, { text: "" }],
      2,
      "untold",
    ],
    [
      "lost its reply to a new message",
      [acts, { text: "Pronto." }],
      2,
      "acted",
    ],
  ] as const)
    test(`an action of an agent that ${name} is known to the next one in every round`, async () => {
      await h.configure("A", "openai");
      await h.configure("B", "openai", { limits: { maxHistoryTokens: 2_000 } });
      const c = await talk();
      await c.turn({
        agent: "A",
        id: 1,
        text: "marca",
        script: [...script],
        ...(note === "acted" ? { newer: { id: 2, content: "e aí?" } } : {}),
      });
      const b = await c.turn({
        agent: "B",
        id,
        text: id === 1 ? "marca" : "e aí?",
        script: [
          {
            calls: [
              {
                name: "private_note",
                args: { content: "palavra ".repeat(3000) },
              },
            ],
          },
          { text: "Já estava marcado." },
        ],
      });
      expect(b.requests).toHaveLength(2);
      const said =
        note === "acted" ? OTHER_AGENT_ACTED_NOTE : OTHER_AGENT_UNTOLD_NOTE;
      for (const r of b.requests) {
        expectAccepted(r);
        expectNothingOfA(r);
        const read = texts(r);
        const at = read.indexOf(said);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(read[at + 1]).toContain(id === 1 ? "marca" : "e aí?");
      }
      // The second round is over the limit, and is where the note would be lost.
      expect(texts(request(b, 1))[0]).toBe(said);
    });
});
