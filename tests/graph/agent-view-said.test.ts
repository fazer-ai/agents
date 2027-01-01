import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import {
  OTHER_AGENT_SAID_NOTE,
  OTHER_AGENT_UNTOLD_NOTE,
  saidInCall,
} from "@/graph/markers";
import type { AgentNudge } from "@/graph/nudge";
import {
  agentSwitch,
  type Conversation,
  type Request,
} from "../utils/agent-switch";
import { outboundUrl } from "../utils/outbound";

// Words a tool delivers to the customer exist in the thread only inside the call. Another agent, which
// does not receive the call, receives what went out, as something that was said, and nothing else of
// the call: no name, no argument, no result.

const h = await agentSwitch("agent-said");
const PICTURE = outboundUrl("/picture");

let nextId = 7_000;
const talk = (): Promise<Conversation> => h.conversation(nextId++);

const history = (r: Request | undefined) =>
  ((r?.body.messages ?? []) as Record<string, unknown>[])
    .filter((m) => m.role !== "system" && m.role !== "developer")
    .map((m) => [m.role, m.content]);

// What agent B is asked with, on the customer's next message.
async function readByB(c: Conversation, id = 50): Promise<Request> {
  const { requests } = await c.turn({
    agent: "B",
    id,
    text: "e agora?",
    script: [{ text: "Pois não." }],
  });
  const asked = requests[0];
  if (!asked) throw new Error("the model was not asked");
  expect(asked.raw).not.toMatch(/fazerSaid|fazerAgent/);
  return asked;
}

const guardrail = (reply: Record<string, unknown>) => ({
  sendImage: { allowedHosts: [new URL(PICTURE).hostname] },
  guardrails: {
    enabled: true,
    provider: "openai",
    model: "gpt-5.4-mini",
    credentialRef: h.keyRef(),
    input: { enabled: false },
    output: {
      enabled: true,
      checks: {
        toxicity: false,
        unsafeContent: false,
        competitorMentions: false,
        promptAdherence: false,
      },
      ...reply,
    },
    external: {
      url: "https://check.example.com/hook",
      credentialRef: h.keyRef(),
    },
  },
});
const refuses = {
  assertSafe: async (u: string) => new URL(u),
  fetchImpl: (async (_u: string, init: RequestInit) =>
    Response.json({
      decision: "block",
      candidateId: JSON.parse(String(init.body)).candidateId,
    })) as unknown as typeof fetch,
};

const transfers = {
  agent: "A" as const,
  id: 1,
  text: "quero falar com alguém",
  script: [
    {
      calls: [
        {
          name: "handoff_to_human",
          args: {
            reason: "MOTIVO-SEGREDO",
            customerMessage: "Vou chamar alguém.",
          },
        },
      ],
    },
    { text: "Já vem." },
  ],
};
const sendsPicture = (url: string) => ({
  agent: "A" as const,
  id: 1,
  text: "tem foto?",
  script: [
    {
      calls: [
        { name: "send_image", args: { url, caption: "Vista da frente" } },
      ],
    },
    { text: "É essa." },
  ],
});

describe.skipIf(!h.up)("what a call said to the customer", () => {
  beforeAll(async () => {
    await h.setUp();
    for (const name of ["A", "B", "C"] as const)
      await h.configure(name, "openai", {
        sendImage: { allowedHosts: [new URL(PICTURE).hostname] },
      });
  });
  afterAll(h.tearDown);

  test("the closing line of a transfer is said once, and what the model wrote after it was never sent", async () => {
    const c = await talk();
    await c.turn(transfers);
    expect(c.sent).toEqual(["Vou chamar alguém."]);
    await c.handBack();
    const b = await readByB(c);
    const read = history(b);
    expect(read[0]).toEqual(["user", "quero falar com alguém"]);
    expect(read[1]).toEqual(["assistant", "Vou chamar alguém."]);
    expect(read.at(-1)).toEqual(["user", "e agora?"]);
    expect(read.filter(([role]) => role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(b.body.messages)).not.toMatch(
      /MOTIVO-SEGREDO|handoff_to_human|Handed off|Já vem/,
    );
  });

  test("the agent that made the transfer reads its own call as before", async () => {
    const c = await talk();
    await c.turn(transfers);
    await c.handBack();
    const { requests } = await c.turn({
      agent: "A",
      id: 2,
      text: "e agora?",
      script: [{ text: "Pois não." }],
    });
    const read = history(requests[0]);
    expect(read.map(([role]) => role).slice(0, 4)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(read[1]?.[1]).not.toBe("Vou chamar alguém.");
    expect(requests[0]?.raw).not.toContain("fazerSaid");
  });

  test("a closing line that did not go out is not something that was said", async () => {
    const c = await talk();
    c.breakSends(true);
    await c.turn(transfers);
    c.breakSends(false);
    expect(c.sent).toEqual([]);
    await c.handBack();
    const { raw } = await readByB(c);
    // Nor what the model wrote after it, which the transfer keeps from going out.
    expect(raw).not.toMatch(/Vou chamar alguém|Já vem/);
  });

  test("a closing line the check replaced is read as it went out", async () => {
    await h.configure(
      "A",
      "openai",
      guardrail({ action: "template", templateMessage: "TEXTO-DO-OPERADOR" }),
    );
    const c = await talk();
    await c.turn({ ...transfers, externalCheck: refuses });
    expect(c.sent).toEqual(["TEXTO-DO-OPERADOR"]);
    await c.handBack();
    const b = await readByB(c);
    expect(history(b)[1]).toEqual(["assistant", "TEXTO-DO-OPERADOR"]);
    expect(b.raw).not.toContain("Vou chamar alguém.");
    await h.configure("A", "openai", {
      sendImage: { allowedHosts: [new URL(PICTURE).hostname] },
    });
  });

  test("a turn that throws after the transfer still leaves its line said", async () => {
    const c = await talk();
    const { out } = await c.turn({
      ...transfers,
      script: [...transfers.script.slice(0, 1), { fail: true }],
    });
    expect(out).toBeInstanceOf(Error);
    expect(c.sent).toEqual(["Vou chamar alguém."]);
    await c.handBack();
    expect(history(await readByB(c))[1]).toEqual([
      "assistant",
      "Vou chamar alguém.",
    ]);
  });

  test("a caption is said, before the reply that went with the picture", async () => {
    const c = await talk();
    await c.turn(sendsPicture(PICTURE));
    expect(c.sent).toEqual(["Vista da frente", "É essa."]);
    const b = await readByB(c);
    expect(history(b)).toEqual([
      ["user", "tem foto?"],
      ["assistant", "Vista da frente"],
      ["assistant", "É essa."],
      ["user", "e agora?"],
    ]);
    expect(JSON.stringify(b.body.messages)).not.toMatch(/picture|send_image/);
  });

  test("a caption is said when the picture was the whole answer, or went with a transfer", async () => {
    const { script, ...picture } = sendsPicture(PICTURE);
    const show = script.slice(0, 1);
    const alone = await talk();
    await alone.turn({ ...picture, script: [...show, { text: "" }] });
    expect(alone.sent).toEqual(["Vista da frente"]);
    expect(history(await readByB(alone))).toEqual([
      ["user", "tem foto?"],
      ["assistant", "Vista da frente"],
      ["user", "e agora?"],
    ]);

    const transferred = await talk();
    await transferred.turn({
      ...picture,
      script: [...show, ...transfers.script],
    });
    const sent = [...transferred.sent];
    expect(sent.toSorted()).toEqual(["Vista da frente", "Vou chamar alguém."]);
    await transferred.handBack();
    const spoken = history(await readByB(transferred))
      .filter(([role]) => role === "assistant")
      .map(([, text]) => text);
    expect(spoken).toEqual(["Vista da frente", "Vou chamar alguém."]);
  });

  test("a provider that gives its calls no id loses neither the caption nor the closing line", async () => {
    const noId = (step: { calls?: { name: string; args: object }[] }) => ({
      calls: step.calls?.map((call) => ({ ...call, id: "" })) as never,
    });
    for (const [turn, said] of [
      [sendsPicture(PICTURE), "Vista da frente"],
      [transfers, "Vou chamar alguém."],
    ] as const) {
      const c = await talk();
      await c.turn({
        ...turn,
        script: [...turn.script.slice(0, 1).map(noId), { text: "DEPOIS" }],
      });
      expect(c.sent[0]).toBe(said);
      const after = c.sent.slice(1);
      await c.handBack();
      const spoken = history(await readByB(c))
        .filter(([role]) => role === "assistant")
        .map(([, text]) => text);
      expect(spoken).toEqual([said, ...after]);
    }
  });

  test("a refused picture and one the channel did not take leave no caption", async () => {
    const refused = await talk();
    await refused.turn(sendsPicture("https://other.example.com/x.png"));
    expect(refused.sent).toEqual(["É essa."]);
    expect((await readByB(refused)).raw).not.toContain("Vista da frente");

    const failed = await talk();
    failed.breakSends(true);
    await failed.turn(sendsPicture(PICTURE));
    failed.breakSends(false);
    expect((await readByB(failed)).raw).not.toContain("Vista da frente");
  });

  const holds = {
    calls: [
      {
        name: "consulta_lenta",
        args: { q: "secreto-lento", __wait_message: "Só um instante." },
      },
    ],
  };

  test("a holding message is said even when the tool then fails, and the failure stays out", async () => {
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "consulta aí",
      script: [holds, { text: "Não consegui agora." }],
    });
    expect(c.sent).toEqual(["Só um instante.", "Não consegui agora."]);
    expect((await c.stored()).flatMap(saidInCall)).toEqual([
      { text: "Só um instante.", holding: true },
    ]);
    const b = await readByB(c);
    expect(history(b)).toEqual([
      ["user", "consulta aí"],
      ["assistant", "Só um instante."],
      ["assistant", "Não consegui agora."],
      ["user", "e agora?"],
    ]);
    expect(JSON.stringify(b.body.messages)).not.toMatch(
      /secreto-lento|503|indispon|consulta_lenta/,
    );
  });

  test("a holding message that did not go out is not said", async () => {
    const c = await talk();
    c.breakSends(true);
    await c.turn({
      agent: "A",
      id: 1,
      text: "consulta aí",
      script: [holds, { text: "" }, { text: "" }],
    });
    c.breakSends(false);
    expect((await readByB(c)).raw).not.toContain("Só um instante.");
  });

  test("said in a turn that failed, it stands ahead of the message the next agent answers", async () => {
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "consulta aí",
      script: [holds, { fail: true }],
    });
    const { requests } = await c.turn({
      agent: "B",
      id: 1,
      text: "consulta aí",
      script: [{ text: "Pois não." }],
    });
    expect(history(requests[0])).toEqual([
      ["user", `${OTHER_AGENT_SAID_NOTE}\n\nSó um instante.`],
      ["user", OTHER_AGENT_UNTOLD_NOTE],
      ["user", "consulta aí"],
    ]);
  });

  test("a follow-up that transfers leaves its line said", async () => {
    const c = await talk();
    await c.turn({
      agent: "A",
      id: 1,
      text: "oi",
      script: [{ text: "Olá." }],
    });
    const nudge: AgentNudge = {
      source: "followup",
      kind: "inactivity",
      summary: "the customer has been inactive for about 60 minutes",
    };
    await c.nudge({ agent: "A", nudge, script: transfers.script });
    expect(c.sent).toEqual(["Olá.", "Vou chamar alguém."]);
    await c.handBack();
    const read = history(await readByB(c));
    expect(read.filter(([role]) => role === "assistant")).toEqual([
      ["assistant", "Olá."],
      ["assistant", "Vou chamar alguém."],
    ]);
  });

  test("a follow-up that throws after the transfer leaves its line said", async () => {
    const c = await talk();
    const { out } = await c.nudge({
      agent: "A",
      nudge: { source: "followup", kind: "inactivity", summary: "sumiu" },
      script: [...transfers.script.slice(0, 1), { fail: true }],
    });
    expect(out).toBeInstanceOf(Error);
    expect(c.sent).toEqual(["Vou chamar alguém."]);
    await c.handBack();
    expect((await readByB(c)).raw).toContain("Vou chamar alguém.");
  });

  test("two agents whose calls carry the same id keep their own words", async () => {
    const c = await talk();
    const picture = (agent: "A" | "B", id: number, caption: string) =>
      c.turn({
        agent,
        id,
        text: `foto ${id}?`,
        script: [
          {
            calls: [
              {
                id: "call_0",
                name: "send_image",
                args: { url: PICTURE, caption },
              },
            ],
          },
          { text: `Resposta ${id}.` },
        ],
      });
    await picture("A", 1, "Primeira");
    await picture("B", 2, "Segunda");
    const { requests } = await c.turn({
      agent: "C",
      id: 3,
      text: "e agora?",
      script: [{ text: "Pois não." }],
    });
    expect(history(requests[0]).map(([, text]) => text)).toEqual([
      "foto 1?",
      "Primeira",
      "Resposta 1.",
      "foto 2?",
      "Segunda",
      "Resposta 2.",
      "e agora?",
    ]);
  });

  test("only the result says it, and the rest of the message is as the tool left it", async () => {
    const c = await talk();
    await c.turn(sendsPicture(PICTURE));
    const stored = await c.stored();
    const marked = stored.filter((m) => saidInCall(m).length > 0);
    expect(marked.map((m) => [m.getType(), m.name])).toEqual([
      ["tool", "send_image"],
    ]);
    expect(saidInCall(marked[0] as BaseMessage)).toEqual([
      { text: "Vista da frente" },
    ]);
    const call = (stored[1] as AIMessage).tool_calls?.[0];
    expect(
      (marked[0] as unknown as { tool_call_id: string }).tool_call_id,
    ).toBe(String(call?.id));
    expect(stored.indexOf(marked[0] as BaseMessage)).toBe(2);
    expect(stored[0]).toBeInstanceOf(HumanMessage);
  });
});
