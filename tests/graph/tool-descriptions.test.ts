import { describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import { PLAYGROUND_NATIVES } from "@/graph/tools/channel-natives";
import {
  buildChannelNativeTools,
  buildNativeTools,
  buildSimulatedNativeTools,
  NATIVE_TOOL_NAMES,
  type ToolCtx,
} from "@/graph/tools/native";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";

// What the model reads of a tool: its description and the JSON Schema of its arguments, field
// descriptions included. The assertions here are about that text, as the provider receives it.
function seen(t: StructuredToolInterface): string {
  return `${t.description}\n${JSON.stringify(z.toJSONSchema(t.schema as z.ZodType))}`;
}

function props(
  t: StructuredToolInterface,
): Record<string, { description?: string }> {
  return (
    (
      z.toJSONSchema(t.schema as z.ZodType) as {
        properties?: Record<string, { description?: string }>;
      }
    ).properties ?? {}
  );
}

function recordingClient(muted = false) {
  const calls: Array<[string, unknown[]]> = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, args]);
      return {};
    };
  const client = {
    muted,
    sendPrivateNote: rec("sendPrivateNote"),
    toggleStatus: rec("toggleStatus"),
    assignToAgent: rec("assignToAgent"),
    assignTeam: rec("assignTeam"),
  } as unknown as ChatwootClient;
  return { client, calls };
}

function byName(tools: StructuredToolInterface[], name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

const kanban = {
  taskId: 11,
  boardName: "Entregas",
  currentStepId: 21,
  currentStepName: "Aguardando assinatura",
  steps: [
    {
      id: 21,
      name: "Aguardando assinatura",
      description: null,
      cancelled: false,
    },
    {
      id: 22,
      name: "Collected",
      description: "só depois da assinatura",
      cancelled: false,
    },
    { id: 23, name: "Cancelado", description: null, cancelled: true },
  ],
  card: {
    title: "Pedido B18",
    description: "x".repeat(300),
    priority: null,
    status: "open",
    value: null,
    startDate: null,
    dueDate: null,
    attributes: {},
    labels: [],
  },
} as unknown as ToolCtx["kanban"];

function fullCtx(over: Partial<ToolCtx> = {}): ToolCtx {
  return {
    client: recordingClient().client,
    conversationId: 7,
    kanban,
    crossInboxCase: {
      config: { ...CROSS_INBOX_CASE_DEFAULTS, targetInboxId: 9 },
      contactId: 55,
    },
    contactFields: { context: ["name"], writable: ["name"] },
    ...over,
  } as ToolCtx;
}

describe("the operator's note reaches every native tool", () => {
  const notes = Object.fromEntries(
    NATIVE_TOOL_NAMES.map((n) => [n, `NOTE-${n}-7f3q`]),
  );
  for (const [label, build] of [
    ["inbox", buildNativeTools],
    ["playground", buildSimulatedNativeTools],
  ] as const) {
    test(`${label}: each tool carries its own note, once, and no other`, () => {
      const tools = build(fullCtx({ toolInstructions: notes }));
      const names = tools.map((t) => t.name);
      // NOTE: The playground leaves out what it cannot simulate; every tool it offers is checked.
      if (label === "inbox")
        expect([...names].sort()).toEqual([...NATIVE_TOOL_NAMES].sort());
      for (const t of tools) {
        const d = t.description;
        expect(d.split(`NOTE-${t.name}-7f3q`).length - 1).toBe(1);
        expect(d).toContain(`Operator guidance: NOTE-${t.name}-7f3q`);
        for (const other of NATIVE_TOOL_NAMES)
          if (other !== t.name) expect(d).not.toContain(`NOTE-${other}-7f3q`);
      }
    });
  }

  test("a blank note changes nothing", () => {
    const plain = buildNativeTools(fullCtx());
    const blank = buildNativeTools(
      fullCtx({
        toolInstructions: {
          private_note: "   ",
          calculator: "",
          send_image: "\n",
        },
      }),
    );
    for (const n of ["private_note", "calculator", "send_image"]) {
      expect(byName(blank, n).description).toBe(byName(plain, n).description);
      expect(byName(blank, n).description).not.toContain("Operator guidance");
    }
  });

  test("send_image: the note sits between the capability and the hosts block, as elsewhere", () => {
    for (const allowedHosts of [[], ["img.exemplo.com"]]) {
      const d = byName(
        buildNativeTools(
          fullCtx({
            sendImage: { allowedHosts } as unknown as ToolCtx["sendImage"],
            toolInstructions: { send_image: "NOTA-img-44" },
          }),
        ),
        "send_image",
      ).description;
      expect(d).toContain(
        "\n\nOperator guidance: NOTA-img-44\n\n<allowed_image_hosts>",
      );
      expect(d).not.toMatch(/imagens-permitidas|nenhum|Nenhum host/);
    }
  });
});

describe("handoff_to_human", () => {
  const modes: Array<[string, Partial<ToolCtx>]> = [
    ["route", {}],
    [
      "pinned",
      { handoff: { mode: "pinned", targetAgentId: 3 } as ToolCtx["handoff"] },
    ],
    [
      "agent_choice with targets",
      {
        handoff: { mode: "agent_choice" } as ToolCtx["handoff"],
        handoffTargets: {
          agents: [{ id: 1, name: "Ana" }],
          teams: [],
        } as unknown as ToolCtx["handoffTargets"],
      },
    ],
    [
      "closed list",
      {
        handoff: { mode: "agent_choice" } as ToolCtx["handoff"],
        handoffDestinations: [
          {
            kind: "team",
            id: 4,
            name: "Sales",
            description: "buying",
            isDefault: true,
          },
        ] as unknown as ToolCtx["handoffDestinations"],
      },
    ],
    [
      "empty closed list",
      {
        handoff: { mode: "agent_choice" } as ToolCtx["handoff"],
        handoffDestinations: [],
      },
    ],
  ];

  for (const [mode, over] of modes) {
    test(`${mode}: \`reason\` is offered only when the note is posted`, () => {
      const off = byName(
        buildNativeTools(fullCtx({ ...over, transferWithSummary: false })),
        "handoff_to_human",
      );
      expect(Object.keys(props(off))).not.toContain("reason");
      expect(off.description).not.toMatch(/private note|summary/i);
      const on = byName(
        buildNativeTools(fullCtx({ ...over, transferWithSummary: true })),
        "handoff_to_human",
      );
      expect(Object.keys(props(on))).toContain("reason");
    });

    test(`${mode}: says what happens, when to use it, and the customerMessage rule once`, () => {
      const t = byName(buildNativeTools(fullCtx(over)), "handoff_to_human");
      const text = seen(t);
      expect(t.description).toMatch(
        /stop answering it until the team hands it back to you/,
      );
      expect(t.description).toMatch(/asks for a person/);
      expect(t.description).toContain("private_note");
      expect(text.split("automated platform notification").length - 1).toBe(1);
      const reason = props(t).reason?.description ?? "";
      expect(reason).toMatch(/customer never sees it/);
      expect(reason).toMatch(/team/);
      expect(reason).toMatch(/limited what may be passed on/);
      expect(reason).toMatch(/do not mention that anything was left out/);
    });
  }

  // NOTE: Both shapes: the strict one strips an undeclared `reason`, the loose one (nothing to pick)
  // hands it to the handler, which is then the only thing between it and a note.
  for (const [shape, over] of [
    ["strict", {}],
    ["loose", { handoff: { mode: "agent_choice" } as ToolCtx["handoff"] }],
  ] as const) {
    test(`${shape}: a \`reason\` sent anyway with the summary off posts no note, and the transfer happens`, async () => {
      const { client, calls } = recordingClient();
      const t = byName(
        buildNativeTools({
          client,
          conversationId: 7,
          transferWithSummary: false,
          ...over,
        }),
        "handoff_to_human",
      );
      await t.invoke({ reason: "MARCA-reason-91", customerMessage: "ok" });
      expect(JSON.stringify(calls)).not.toContain("MARCA-reason-91");
      expect(
        calls.some(([n, a]) => n === "toggleStatus" && a[1] === "open"),
      ).toBe(true);
    });
  }

  test("loose shape: undeclared fields of the wrong type do not break the transfer, and a muted turn sends no line", async () => {
    const { client, calls } = recordingClient(true);
    for (const args of [
      { reason: 42, assignTo: 7 },
      { customerMessage: 42 },
      { customerMessage: "LINHA-muda-33" },
    ]) {
      const handoffState: NonNullable<ToolCtx["handoffState"]> = {
        customerMessage: null,
        completed: false,
      };
      const t = byName(
        buildNativeTools({
          client,
          conversationId: 7,
          transferWithSummary: false,
          handoff: { mode: "agent_choice" } as ToolCtx["handoff"],
          handoffState,
        }),
        "handoff_to_human",
      );
      const out = String(await t.invoke(args as never));
      expect(out).toMatch(/^Handed off to a human/);
      expect(out).not.toContain("LINHA-muda-33");
      // NOTE: A muted turn sends nothing, so a line passed anyway is not recorded for delivery.
      expect(handoffState.customerMessage ?? null).toBeNull();
    }
    expect(
      calls.some(([n, a]) => n === "toggleStatus" && a[1] === "open"),
    ).toBe(true);
    expect(calls.some(([n]) => n === "sendPrivateNote")).toBe(false);
  });

  test("the note example keeps to what the customer allowed", () => {
    const t = byName(buildNativeTools(fullCtx()), "handoff_to_human");
    const note = byName(buildNativeTools(fullCtx()), "private_note");
    for (const d of [
      props(t).reason?.description ?? "",
      props(note).content?.description ?? "",
    ]) {
      expect(d).toContain("the order number and the delay");
      expect(d).not.toContain("only the order number");
    }
  });

  test("an empty closed list offers no `assignTo` and no empty block", () => {
    const t = byName(
      buildNativeTools(
        fullCtx({
          handoff: { mode: "agent_choice" } as ToolCtx["handoff"],
          handoffDestinations: [],
        }),
      ),
      "handoff_to_human",
    );
    expect(Object.keys(props(t))).not.toContain("assignTo");
    expect(t.description).not.toContain("<handoff_destinations>");
  });
});

describe("a description names another tool only when the turn offers it", () => {
  const seenOf = (
    allowed: string[],
    name: string,
    over: Partial<ToolCtx> = {},
  ) => seen(byName(buildNativeTools(fullCtx(over), allowed), name));

  test("each pointer is there when both tools are granted", () => {
    const all = [...NATIVE_TOOL_NAMES];
    expect(seenOf(all, "handoff_to_human")).toContain("private_note");
    expect(seenOf(all, "private_note")).toContain("handoff_to_human");
  });

  test("and gone when the other one is not granted", () => {
    expect(seenOf(["handoff_to_human"], "handoff_to_human")).not.toContain(
      "private_note",
    );
    expect(seenOf(["private_note"], "private_note")).not.toContain(
      "handoff_to_human",
    );
    const update = seenOf(["update_kanban_task"], "update_kanban_task");
    // NOTE: With a card, update_kanban_task names no other tool: pointing at kanban_move_card from it
    // makes the model move the card when the customer only asks for the status.
    expect(update).not.toContain("kanban_move_card");
    expect(update).not.toContain("private_note");
  });

  test("and gone on a note turn, which never hands off", () => {
    const d = seenOf([...NATIVE_TOOL_NAMES], "private_note", {
      client: recordingClient(true).client,
      noteTurn: true,
    });
    expect(d).not.toContain("handoff_to_human");
    // A channel that passes its own map (the playground, a detached turn) still runs a note turn.
    const own = seen(
      byName(
        buildChannelNativeTools(
          fullCtx({ client: recordingClient(true).client, noteTurn: true }),
          [...NATIVE_TOOL_NAMES],
          PLAYGROUND_NATIVES,
        ),
        "private_note",
      ),
    );
    expect(own).not.toContain("handoff_to_human");
  });
});

describe("kanban tools", () => {
  test("a card whose steps could not be listed promises no steps", () => {
    const t = byName(
      buildNativeTools(
        fullCtx({
          kanban: { ...kanban, steps: [] } as ToolCtx["kanban"],
        }),
      ),
      "kanban_move_card",
    );
    expect(seen(t)).not.toContain("<available_steps>");
    expect(t.description).toMatch(/no step to move it to/);
  });

  // NOTE: With a card, the description keeps its argument-first text: telling the model not to use it
  // to check the step made it move the card more under an operator prompt that asks for moves.
  test("move: every step carries its name in the attribute", () => {
    const t = byName(buildNativeTools(fullCtx()), "kanban_move_card");
    expect(t.description).toContain(
      "<current_step>Aguardando assinatura</current_step>",
    );
    expect(t.description).toContain('<step name="Aguardando assinatura"/>');
    expect(t.description).toContain(
      '<step name="Collected">só depois da assinatura</step>',
    );
    expect(t.description).toContain(
      '<step name="Cancelado" status="cancelled"/>',
    );
    expect(t.description).not.toContain(">Cancelado</step>");
  });

  test("without a card: no step to read, no block promised, no tool that does not exist", () => {
    const tools = buildNativeTools(fullCtx({ kanban: undefined }));
    const move = byName(tools, "kanban_move_card");
    expect(move.description).toMatch(/no step you can read/);
    expect(move.description).toMatch(/use another tool that can/);
    // NOTE: No block is rendered without a card, so no argument description may point at one.
    for (const n of ["kanban_move_card", "update_kanban_task"])
      expect(seen(byName(tools, n))).not.toMatch(
        /<available_steps>|<current_card>|<kanban_card/,
      );
    expect(move.description).not.toContain("<kanban_card");
    const update = byName(tools, "update_kanban_task");
    expect(update.description).not.toContain("<current_card>");
    expect(seen(update)).not.toMatch(/amount|value/i);
    expect(update.description).toMatch(/has no kanban card/);
  });

  // NOTE: Any change to these texts moved the card more often in a status-only conversation, so
  // what the model reads of this tool stays exactly as it is, with a card and without one.
  test("update_kanban_task reads the same, with a card and without one", () => {
    const schema =
      '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"title":{"description":"New card title.","type":"string","minLength":1,"maxLength":255},"description":{"description":"New card description.","type":"string","maxLength":5000},"priority":{"description":"Card priority.","type":"string","enum":["urgent","high","medium","low"]},"dueDate":{"description":"Due date, ISO 8601 (date or datetime).","type":"string"},"startDate":{"description":"Start date, ISO 8601 (date or datetime).","type":"string"}},"additionalProperties":false}';
    const withCard = byName(
      buildNativeTools(fullCtx(), ["update_kanban_task"]),
      "update_kanban_task",
    );
    expect(withCard.description).toBe(
      `Update this conversation's kanban card: its title, description, priority (one of urgent/high/medium/low) and/or scheduled dates. Provide ONLY the fields you want to change; the card's current values are shown in \`<current_card>\` below. Dates are ISO 8601 (e.g. "2026-06-20" or "2026-06-20T14:00:00-03:00") and the start date must not be after the due date. To move the card between funnel steps, add a label, set a custom attribute or change the amount, use the dedicated tools instead.\n\n<current_card board="Entregas">\n  <title>Pedido B18</title>\n  <description truncated="true">${"x".repeat(79)}\u2026</description>\n</current_card>`,
    );
    expect(JSON.stringify(z.toJSONSchema(withCard.schema as z.ZodType))).toBe(
      schema,
    );
    const noCard = byName(
      buildNativeTools(fullCtx({ kanban: undefined }), ["update_kanban_task"]),
      "update_kanban_task",
    );
    expect(noCard.description).toBe(
      "Change fields of this conversation's kanban card. This conversation has no kanban card, so this tool does nothing.",
    );
    expect(JSON.stringify(z.toJSONSchema(noCard.schema as z.ZodType))).toBe(
      schema,
    );
  });

  test("with a card: the cut description is marked as cut", () => {
    const t = byName(buildNativeTools(fullCtx()), "update_kanban_task");
    expect(t.description).toContain('<description truncated="true">');
  });
});

describe("the other tools", () => {
  test("resolve_conversation: when not to, and when the close happens", () => {
    const deferred = byName(
      buildNativeTools(fullCtx({ turnState: {} as ToolCtx["turnState"] })),
      "resolve_conversation",
    ).description;
    const now = byName(
      buildNativeTools(fullCtx()),
      "resolve_conversation",
    ).description;
    for (const d of [deferred, now]) {
      expect(d).toMatch(/after handing the conversation off/);
      expect(d).toMatch(/waiting for something from the customer/);
      expect(d).toMatch(/could not resolve/);
    }
    expect(deferred).toMatch(/after your final reply/);
    expect(now).not.toMatch(/after your final reply/);
  });

  test("private_note: who reads it, and `content` described", () => {
    const t = byName(buildNativeTools(fullCtx()), "private_note");
    expect(t.description).toMatch(/customer never sees it/);
    expect(props(t).content?.description).toMatch(
      /limited what may be passed on/,
    );
  });

  test("set_voice_preference: no setting the model cannot see, and the value is read, not called", () => {
    const t = byName(
      buildNativeTools(fullCtx({ contactVoiceReply: true })),
      "set_voice_preference",
    );
    expect(t.description).not.toMatch(/reply mode/i);
    expect(t.description).toMatch(/with no call/);
    expect(t.description).toMatch(/when this turn started/);
    expect(t.description).toMatch(/result if you saved one in this turn/);
    expect(t.description).toMatch(/only when this agent is set to follow/);
    expect(t.description).toMatch(
      /confirm to the customer only what the result says/,
    );
    expect(t.description).not.toMatch(/always saved/);
    expect(t.description).toContain(
      "<current_preference>audio</current_preference>",
    );
  });

  test("set_custom_attribute: `key` and `value` described, scopes read as a list", () => {
    const t = byName(
      buildNativeTools(fullCtx({ kanban: undefined })),
      "set_custom_attribute",
    );
    expect(props(t).key?.description).toBeTruthy();
    expect(props(t).value?.description).toBeTruthy();
    expect(t.description).not.toContain("the conversation, the contact.");
  });

  test("set_custom_attribute: a card attribute is seen on the card, listed or not", () => {
    const listed = byName(buildNativeTools(fullCtx()), "set_custom_attribute");
    expect(listed.description).toMatch(/on the card in the kanban board/);
    const bare = byName(
      buildNativeTools(fullCtx({ contactFields: undefined })),
      "set_custom_attribute",
    );
    expect(bare.description).toContain("scope='task'");
    expect(bare.description).toMatch(/on the card in the kanban board/);
  });

  test("set_custom_attribute: no `<known_attributes>` promised when none is rendered", () => {
    const t = byName(
      buildNativeTools(
        fullCtx({ kanban: undefined, contactFields: undefined }),
      ),
      "set_custom_attribute",
    );
    expect(t.description).not.toContain("<known_attributes>");
    expect(seen(t)).not.toContain("<known_attributes>");
  });

  test("set_labels: the current labels once, and the scopes read as a list without a card", () => {
    const t = byName(
      buildNativeTools(
        fullCtx({
          kanban: undefined,
          shownLabels: { conversation: ["rotulo-zz91"] },
        }),
      ),
      "set_labels",
    );
    expect(seen(t).split("rotulo-zz91").length - 1).toBe(1);
    expect(t.description).toContain("the conversation or the contact");
    expect(t.description).toMatch(/when this turn started/);
    expect(t.description).toMatch(/this tool's result has the new labels/);
  });

  test("set_labels: a list cut at the ceiling is marked, and the model is told", () => {
    const many = Array.from({ length: 40 }, (_, i) => `l${i}`);
    const cut = byName(
      buildNativeTools(fullCtx({ shownLabels: { conversation: many } })),
      "set_labels",
    ).description;
    expect(cut).toContain('<conversation truncated="true">');
    expect(cut).toMatch(/a label missing from it may still be set/);
    const whole = byName(
      buildNativeTools(fullCtx({ shownLabels: { conversation: ["a"] } })),
      "set_labels",
    ).description;
    expect(whole).not.toContain("truncated");
  });

  test("skip_reply on a muted turn does not promise a handoff for `detail`", () => {
    const t = byName(
      buildNativeTools(fullCtx({ client: recordingClient(true).client })),
      "skip_reply",
    );
    expect(props(t).detail?.description ?? "").not.toMatch(/handed over/);
  });
});
