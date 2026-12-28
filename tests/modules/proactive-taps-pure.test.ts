import { describe, expect, test } from "bun:test";
import { ingestedMessages, ingestThreadMessageId } from "@/graph/ingest";
import { isProactiveRecord } from "@/graph/markers";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { actionReplyText } from "@/modules/proactive-messages/action";
import { chatwootTapOf } from "@/modules/proactive-messages/chatwoot-channel";
import {
  optionForTap,
  type ProactiveOption,
  proactiveDefinitionWriteSchema,
  readProactiveOptions,
  renderActionArgs,
} from "@/modules/proactive-messages/definition";
import {
  PROACTIVE_PROMPT_SECTION,
  renderSendRecord,
  renderTapRecord,
} from "@/modules/proactive-messages/record";

// The pure halves of a tap on a proactive message's option (docs/proactive-messages.md): how the
// Chatwoot event is read, which option a tap names, the arguments a fixed action hands its tool, the
// text the customer gets back, and what the agent reads about it.

const ACTION: ProactiveOption["behavior"] = {
  type: "action",
  tool: { kind: "http", id: "7" },
  args: { appointment: "{{data.appointment_id}}" },
  handoffTeamId: null,
  labels: [],
  resolve: false,
  retry: { enabled: true, attempts: 3, windowSeconds: 60 },
  onFailure: { labels: [], handoffTeamId: null },
  reply: {
    success: "Consulta confirmada!",
    failure: "Não consegui confirmar agora, um atendente vai falar com você.",
    field: null,
  },
};

const OPTIONS: ProactiveOption[] = [
  { index: 0, text: "Confirmar", behavior: ACTION },
  { index: 1, text: "Remarcar", behavior: { type: "agent" } },
];

// A message_created as the fork sends it, with or without the tap marker.
function incoming(contentAttributes: Record<string, unknown> | null) {
  const n = normalizeChatwootEvent({
    event: "message_created",
    id: 901,
    content: "Confirmar",
    message_type: "incoming",
    private: false,
    ...(contentAttributes ? { content_attributes: contentAttributes } : {}),
    conversation: { id: 55, inbox_id: 3 },
  });
  if (!n) throw new Error("unreachable: the fixture event is valid");
  return n;
}

describe("reading a tap off the Chatwoot event", () => {
  test("a tap carries the quoted message and the button's payload", () => {
    const n = incoming({
      in_reply_to: 800,
      in_reply_to_external_id: "wamid.X",
      button_reply: {
        type: "template_button",
        id: "Confirmar",
        title: "Confirmar",
      },
    });
    expect(chatwootTapOf(n.message ?? null)).toEqual({
      messageId: 901,
      inReplyTo: 800,
      buttonId: "Confirmar",
      title: "Confirmar",
    });
  });

  test("the customer typing the button's title is not a tap", () => {
    expect(chatwootTapOf(incoming(null).message ?? null)).toBeNull();
  });

  test("a quote of the template with typed text is not a tap", () => {
    expect(
      chatwootTapOf(incoming({ in_reply_to: 800 }).message ?? null),
    ).toBeNull();
  });

  test("a button marker with nothing quoted is not a tap on a message of ours", () => {
    expect(
      chatwootTapOf(
        incoming({
          button_reply: {
            type: "interactive_button",
            id: "b1",
            title: "Sim",
          },
        }).message ?? null,
      ),
    ).toBeNull();
  });

  test("read off the message list: the customer's own tap, and nothing else that carries the marker", () => {
    const listed = (row: object) =>
      chatwootTapOf(parseChatwootMessages([row])[0] ?? null);
    const item = {
      id: 901,
      message_type: 0,
      private: false,
      content_attributes: {
        in_reply_to: 800,
        button_reply: { type: "template_button", id: "Sim", title: "Sim" },
      },
    };
    expect(listed(item)).toEqual({
      messageId: 901,
      inReplyTo: 800,
      buttonId: "Sim",
      title: "Sim",
    });
    expect(listed({ ...item, private: true })).toBeNull();
    expect(listed({ ...item, message_type: 1 })).toBeNull();
    expect(listed({ ...item, content_attributes: null })).toBeNull();
  });
});

describe("which option a tap names", () => {
  test("by the button's payload, which is the title when the template set none", () => {
    expect(optionForTap(OPTIONS, "Remarcar")?.index).toBe(1);
    expect(optionForTap(OPTIONS, " Confirmar ")?.index).toBe(0);
  });

  test("a payload no option has names none", () => {
    expect(optionForTap(OPTIONS, "Cancelar")).toBeNull();
    expect(optionForTap(OPTIONS, "")).toBeNull();
  });
});

describe("the stored options", () => {
  test("an option saved before fixed actions reads as left to the agent", () => {
    expect(readProactiveOptions([{ index: 0, text: "Confirmar" }])).toEqual([
      { index: 0, text: "Confirmar", behavior: { type: "agent" } },
    ]);
  });

  test("a fixed action without its answer texts is refused", () => {
    const r = proactiveDefinitionWriteSchema.safeParse({
      key: "lembrete",
      name: "Lembrete",
      inboxId: "1",
      template: { name: "t", language: "pt_BR", category: "UTILITY" },
      options: [
        {
          index: 0,
          text: "Confirmar",
          behavior: {
            type: "action",
            tool: { kind: "http", id: "7" },
            reply: { success: "ok" },
          },
        },
      ],
    });
    expect(r.success).toBe(false);
  });

  test("a fixed action keeps its settings through a read", () => {
    const [o] = readProactiveOptions([OPTIONS[0]]);
    expect(o?.behavior).toEqual(ACTION);
  });
});

describe("the arguments a fixed action hands its tool", () => {
  const data = { appointment_id: 4512, name: "Ana", date: "18/12" };

  test("a value that is only a placeholder keeps the field's type", () => {
    expect(
      renderActionArgs({ appointment: "{{data.appointment_id}}" }, data),
    ).toEqual({ appointment: 4512 });
  });

  test("a whole placeholder hands a list or an object over as the data holds it", () => {
    const structured = {
      items: [{ code: "A1", qty: 2 }],
      patient: { id: 7, name: "Ana" },
      nothing: null,
    };
    expect(
      renderActionArgs(
        {
          items: "{{data.items}}",
          patient: "{{ data.patient }}",
          nothing: "{{data.nothing}}",
          absent: "{{data.absent}}",
        },
        structured,
      ),
    ).toEqual({
      items: [{ code: "A1", qty: 2 }],
      patient: { id: 7, name: "Ana" },
      nothing: null,
    });
  });

  test("placeholders inside text are filled as text", () => {
    expect(
      renderActionArgs(
        { note: "Confirmado por {{data.name}} em {{ data.date }}" },
        data,
      ),
    ).toEqual({ note: "Confirmado por Ana em 18/12" });
  });

  test("a fixed value passes as written", () => {
    expect(renderActionArgs({ status: "confirmed" }, data)).toEqual({
      status: "confirmed",
    });
  });

  test("an argument whose only field the data lacks is left out, for the tool to refuse", () => {
    expect(renderActionArgs({ appointment: "{{data.missing}}" }, data)).toEqual(
      {},
    );
  });
});

describe("the text the customer gets back", () => {
  const reply = {
    success: "Consulta confirmada!",
    failure: "Não consegui confirmar.",
    field: "result.message",
  };

  test("the tool failed: the failure text", () => {
    expect(
      actionReplyText(reply, {
        ok: false,
        response: { result: { message: "x" } },
      }),
    ).toBe("Não consegui confirmar.");
  });

  test("the named field of the answer, when it holds text", () => {
    expect(
      actionReplyText(reply, {
        ok: true,
        response: { result: { message: "Confirmada para 18/12 às 14h." } },
      }),
    ).toBe("Confirmada para 18/12 às 14h.");
  });

  test("the success text when the field is missing or not text", () => {
    expect(actionReplyText(reply, { ok: true, response: { result: {} } })).toBe(
      "Consulta confirmada!",
    );
    expect(
      actionReplyText(reply, {
        ok: true,
        response: { result: { message: { a: 1 } } },
      }),
    ).toBe("Consulta confirmada!");
    expect(
      actionReplyText(reply, {
        ok: true,
        response: { result: { message: "  " } },
      }),
    ).toBe("Consulta confirmada!");
  });

  test("the success text when no field is named", () => {
    expect(
      actionReplyText(
        { ...reply, field: null },
        { ok: true, response: { result: { message: "x" } } },
      ),
    ).toBe("Consulta confirmada!");
  });
});

describe("what the agent reads about a tap", () => {
  const base = {
    name: "Lembrete de consulta",
    key: "lembrete",
    optionText: "Confirmar",
    sentAt: new Date("2026-12-17T12:00:00Z"),
    timezone: "America/Sao_Paulo",
    data: { name: "Ana", date: "18/12" },
  };

  test("a fixed action: which option, what ran, the result and the text sent", () => {
    const text = renderTapRecord({
      ...base,
      outcome: {
        kind: "action",
        toolName: "Confirmar consulta",
        result: "succeeded",
        detail: null,
        replyText: "Consulta confirmada!",
      },
    });
    expect(text).toContain('Opção tocada: "Confirmar"');
    expect(text).toContain("Lembrete de consulta (lembrete)");
    expect(text).toContain("Ação executada: Confirmar consulta");
    expect(text).toContain("concluída com sucesso");
    expect(text).toContain("Consulta confirmada!");
    expect(text).not.toContain("falhou");
  });

  test("a failed action says it failed and carries the failure text", () => {
    const text = renderTapRecord({
      ...base,
      outcome: {
        kind: "action",
        toolName: "Confirmar consulta",
        result: "failed",
        detail: "HTTP 500: erro interno",
        replyText: "Não consegui confirmar.",
      },
    });
    expect(text).toContain("Resultado: falhou");
    expect(text).not.toContain("concluída com sucesso");
    expect(text).toContain("HTTP 500: erro interno");
    expect(text).toContain("Não consegui confirmar.");
  });

  test("an action that was not run says so, and never that it ran", () => {
    for (const [why, reason] of [
      ["replaced", "outra opção"],
      ["withdrawn", "reiniciada"],
    ] as const) {
      const text = renderTapRecord({
        ...base,
        outcome: { kind: "not_run", why },
      });
      expect(text).toContain("NÃO foi executada");
      expect(text).toContain(reason);
      expect(text).toContain('Opção tocada: "Confirmar"');
      expect(text).not.toContain("sistema da empresa executou");
      expect(text).not.toContain("Ação executada");
      expect(text).not.toContain("falhou");
    }
  });

  test("an option left to the agent: no automatic action, with the data", () => {
    const text = renderTapRecord({ ...base, outcome: { kind: "agent" } });
    expect(text).toContain("Nenhuma ação automática foi executada");
    expect(text).toContain("name: Ana");
    expect(text).not.toContain("Ação executada");
  });

  test("the send record says what each option does", () => {
    const text = renderSendRecord({
      name: "Lembrete",
      key: "lembrete",
      description: "",
      text: "Olá",
      data: {},
      options: OPTIONS,
      answerUntil: new Date("2026-12-20T12:00:00Z"),
      timezone: "America/Sao_Paulo",
    });
    expect(text).toContain('"Confirmar": ação fixa no sistema da empresa');
    expect(text).toContain('"Remarcar": nenhuma ação automática');
  });

  test("the prompt section explains a tap and its records", () => {
    expect(PROACTIVE_PROMPT_SECTION).toContain("registro do toque");
    expect(PROACTIVE_PROMPT_SECTION).toContain("ação fixa");
    expect(PROACTIVE_PROMPT_SECTION).toContain("nenhuma ação automática");
  });

  test("a tap record never takes the thread id of the customer's own message", () => {
    const record = { dispatchId: "1", answerUntil: null, tap: true };
    expect(ingestThreadMessageId(901, record)).not.toBe(
      ingestThreadMessageId(901),
    );
    const [m] = ingestedMessages(
      "proactive_record",
      "x",
      null,
      false,
      901,
      null,
      [],
      record,
    );
    expect(m?.id).toBe(ingestThreadMessageId(901, record));
    expect(m && isProactiveRecord(m)).toBe(true);
  });
});

describe("a tap whose text names more than one option", () => {
  test("names none: the agent gets it as an ordinary message", () => {
    expect(
      optionForTap(
        [
          { index: 0, text: "Sim", behavior: { type: "agent" } },
          { index: 1, text: " Sim", behavior: { type: "agent" } },
        ],
        "Sim",
      ),
    ).toBeNull();
  });
});
