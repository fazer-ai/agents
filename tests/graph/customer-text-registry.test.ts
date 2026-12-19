import { describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { toJSONSchema } from "zod";
import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import {
  customerTextOf,
  DYNAMIC_ARG_AUDIENCE,
  HOLDING_MESSAGE_ARG,
  readByRules,
  TOOL_ARG_AUDIENCE,
  TRANSFER_LINE_ARG,
} from "@/graph/tools/customer-text";
import { buildDocumentTools } from "@/graph/tools/documents";
import {
  ASKS_WAIT_MESSAGE,
  buildHttpTool,
  WAIT_MESSAGE_ARG,
} from "@/graph/tools/http";
import {
  buildNativeTools,
  buildSimulatedNativeTools,
} from "@/graph/tools/native";
import { buildRagTools } from "@/graph/tools/rag";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CONTACT_FIELDS } from "@/modules/chatwoot/contact-fields";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";
import {
  buildToolpackTools,
  getToolpackToolNames,
  type ToolpackCtx,
} from "@/modules/integrations/toolpacks";

// The turn review's rules read every argument through which the model's text reaches the customer
// (customer-text.ts). The registry is only as good as its coverage, so this walks every tool the
// product builds, in every shape that adds an argument, and asks that each argument be listed.

type Ctx = Parameters<typeof buildNativeTools>[0];
const natives = (over: Record<string, unknown> = {}): Ctx =>
  ({
    client: {} as ChatwootClient,
    conversationId: 7,
    kanban: {
      taskId: 3,
      currentStepId: 1,
      boardName: "Funil",
      card: {},
      steps: [{ id: 1, name: "Novo" }],
    },
    contactFields: { writable: [...CONTACT_FIELDS] },
    crossInboxCase: {
      // A subject that asks for a summary adds that argument.
      config: {
        ...CROSS_INBOX_CASE_DEFAULTS,
        targetInboxId: 9,
        subjectTemplate: "{{summary}}",
      },
      contactId: 55,
    },
    ...over,
  }) as unknown as Ctx;

const PACKS = [
  "ASAAS",
  "GOOGLE_CALENDAR",
  "GOOGLE_DRIVE",
  "GOOGLE_SHEETS",
  "RESEND",
] as const;
// `config`: the shapes that add an argument. Several calendars add `calendarId`, and an invitation
// the agent addresses adds `attendeeEmail`.
const pack = (
  type: (typeof PACKS)[number],
  config: Record<string, unknown> = { calendarIds: ["primary"] },
) =>
  buildToolpackTools(
    [
      {
        instanceId: 1n,
        catalogType: type,
        config,
        credentialRef: "cred",
        enabledTools: getToolpackToolNames(type),
      },
    ],
    {
      tenantId: 1n,
      base: {} as never,
      threadId: "1:1:1",
      resolveCredential: async () => "tok",
      assertSafe: async () => undefined,
      fetchImpl: fetch,
    } as ToolpackCtx,
  );

const argsOf = (t: StructuredToolInterface): string[] =>
  Object.keys(
    (toJSONSchema(t.schema as never) as { properties?: object }).properties ??
      {},
  );

const everyTool = (): StructuredToolInterface[] => [
  ...buildNativeTools(natives()),
  // The handoff that lets the model pick who takes the case adds `assignTo`.
  ...buildNativeTools(natives({ handoff: { mode: "agent_choice" } })),
  // The agent that asks what the conversation says before a card move adds `basis`.
  ...buildNativeTools(natives({ kanbanRequireBasis: true })),
  ...buildSimulatedNativeTools(natives()),
  // Two bases, so the search shows the argument that picks one.
  ...buildRagTools(
    {
      tenantId: 1n,
      base: {} as never,
      threadId: "1:1:1",
      knowledgeBaseIds: [1n, 2n],
      knowledgeBases: [
        { id: 1n, name: "Preços", description: null },
        { id: 2n, name: "Unidades", description: null },
      ],
    } as never,
    ["search_knowledge", "suggest_kb_entry"],
  ),
  ...PACKS.flatMap((type) => pack(type)),
  ...pack("GOOGLE_CALENDAR", {
    calendarIds: ["a", "b"],
    inviteCustomer: "agent",
  }),
];

describe("the registry of text that reaches the customer", () => {
  // The bug it catches: a tool, or a new argument of one, whose text the customer reads and the
  // rules never see, because nobody said which kind of argument it is.
  test("every argument of every tool the product builds is classified", () => {
    const unlisted = everyTool().flatMap((t) =>
      argsOf(t)
        .filter((arg) => TOOL_ARG_AUDIENCE[t.name]?.[arg] === undefined)
        .map((arg) => `${t.name}.${arg}`),
    );
    expect([...new Set(unlisted)]).toEqual([]);
    const built = new Set(everyTool().map((t) => t.name));
    expect([...NATIVE_TOOL_NAMES].filter((n) => !built.has(n))).toEqual([]);
    // And nothing stale: a tool that no longer exists reads no call.
    expect(Object.keys(TOOL_ARG_AUDIENCE).filter((n) => !built.has(n))).toEqual(
      [],
    );
  });

  test("the arguments the customer reads are these, and the rules read the transfer's line alone", () => {
    const read = Object.entries(TOOL_ARG_AUDIENCE).flatMap(([tool, args]) =>
      Object.entries(args)
        .filter(([, who]) => who !== "internal")
        .map(([arg, who]) => `${tool}.${arg}:${who}`),
    );
    expect(read.sort()).toEqual([
      "asaas_create_pix_charge.description:customer",
      "asaas_payment_link_create.description:customer",
      "asaas_payment_link_create.name:customer",
      "calendar_create_event.description:customer",
      "calendar_create_event.summary:customer",
      "calendar_update_event.description:customer",
      "calendar_update_event.summary:customer",
      "drive_send_file.caption:customer",
      "handoff_to_human.customerMessage:transfer",
      "open_case_in_inbox.customer_message:customer",
      "open_case_in_inbox.handoff_message:customer",
      "open_case_in_inbox.summary:customer",
      "react_to_message.emoji:customer",
      "resend_send_email.html:customer",
      "resend_send_email.subject:customer",
      "send_image.caption:customer",
    ]);
    expect(Object.keys(TOOL_ARG_AUDIENCE).filter(readByRules)).toEqual([
      "handoff_to_human",
    ]);
    // The calls that hand the conversation to a person, and the argument whose absence makes
    // that silent: wider than what the rules read.
    expect(TRANSFER_LINE_ARG).toEqual({
      handoff_to_human: "customerMessage",
      open_case_in_inbox: "handoff_message",
    });
  });

  // The bug it catches: the inventory walked only the tools with a fixed name, so the values of
  // a document and the holding message of a slow request were text the customer reads that
  // nothing classified.
  test("a tool the operator defines is classified by its family, and the rules read none of it", () => {
    const [doc] = buildDocumentTools(
      [
        {
          templateId: 1n,
          name: "Orçamento",
          slug: "orcamento",
          description: null,
          fields: [
            { name: "cliente", label: "Cliente", type: "text", required: true },
            { name: "itens", label: "Itens", type: "lineItems" },
          ],
        },
      ] as never,
      { tenantId: 1n, simulate: true } as never,
    );
    const http = buildHttpTool(
      {
        name: "consulta_pedido",
        method: "GET",
        urlTemplate: "https://8.8.8.8/pedidos/{{numero}}",
        allowedHosts: ["8.8.8.8"],
        headers: {},
        inputSchema: { numero: { type: "string", description: "Número" } },
        credentialRef: null,
        ackMessage: "Um instante, vou consultar.",
      },
      { resolveCredential: async () => null },
    );
    if (!doc) throw new Error("no document tool was built");
    expect((http as { [ASKS_WAIT_MESSAGE]?: true })[ASKS_WAIT_MESSAGE]).toBe(
      true,
    );
    expect(HOLDING_MESSAGE_ARG).toBe(WAIT_MESSAGE_ARG);
    const audience = (
      t: StructuredToolInterface,
      family: keyof typeof DYNAMIC_ARG_AUDIENCE,
    ) =>
      Object.fromEntries(
        argsOf(t).map((arg) => [arg, DYNAMIC_ARG_AUDIENCE[family](arg)]),
      );
    expect(audience(doc, "document")).toEqual({
      cliente: "customer",
      itens: "customer",
    });
    expect(audience(http, "http")).toEqual({
      numero: "internal",
      [WAIT_MESSAGE_ARG]: "customer",
    });
    // Neither has a row of its own, so the rules read no argument of theirs.
    for (const [t, args] of [
      [doc, { cliente: "Vou encaminhar seu caso." }],
      [http, { numero: "1", [WAIT_MESSAGE_ARG]: "Vou encaminhar seu caso." }],
    ] as const) {
      expect(TOOL_ARG_AUDIENCE[t.name]).toBeUndefined();
      expect(readByRules(t.name)).toBe(false);
      expect(customerTextOf({ name: t.name, args })).toEqual([]);
    }
  });

  // The text is read as the handler delivers it: trimmed, a placeholder read as nothing.
  test("a transfer's line is read as delivered, and no other argument is", () => {
    expect([
      customerTextOf({
        name: "handoff_to_human",
        args: {
          reason: "interno",
          customerMessage: "  Um atendente vai continuar.  ",
        },
      }),
      customerTextOf({
        name: "handoff_to_human",
        args: { customerMessage: " N/A " },
      }),
      customerTextOf({
        name: "open_case_in_inbox",
        args: { customer_message: "Abri.", handoff_message: "Um atendente." },
      }),
      customerTextOf({ name: "send_image", args: { caption: "Oi." } }),
    ]).toEqual([
      [{ field: "customerMessage", text: "Um atendente vai continuar." }],
      [],
      [],
      [],
    ]);
  });
});
