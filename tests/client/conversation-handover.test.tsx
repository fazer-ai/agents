/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  type Conversation,
  renderConversation,
  stubConversationApi,
} from "../utils/conversation-page";

// The conversation page while a conversation is handed to another agent: who answers it and since when, the
// agents that can take it and why the others cannot, what the chosen one does first, and how it ended.
//
// Assertions reduce to strings or booleans before `expect`: a failing one that holds a DOM node serializes
// a cyclic happy-dom tree and stalls the runner.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const AGENTS = [
  { id: "41", name: "Atendente", ofInbox: true, reason: "same-agent" },
  { id: "42", name: "Desligado", ofInbox: false, reason: "off" },
  { id: "43", name: "Vendas", ofInbox: false, reason: null },
];
const OPTIONS = {
  blocked: null,
  withTeam: false,
  holder: "agent",
  first: "answers-now",
  agents: AGENTS,
};

async function open(
  over: Partial<Record<keyof Conversation, unknown>> = {},
  options: Record<string, unknown> = {},
) {
  const stub = stubConversationApi(over, "AGENT");
  stub.handoverOptions = { ...OPTIONS, ...options };
  stub.handoverAnswer.body = { outcome: "handed-over", answersNow: true };
  await renderConversation(stub);
  fireEvent.click(
    screen.getByRole("button", { name: "Hand to another agent" }),
  );
  await waitFor(() => {
    if (!screen.queryByRole("dialog")?.textContent?.includes("Cancel"))
      throw new Error("not open yet");
  });
  return stub;
}
const dialog = () => within(screen.getByRole("dialog"));
const radio = (name: string) =>
  dialog().getByRole("radio", { name: new RegExp(name) }) as HTMLInputElement;
const confirm = () =>
  dialog().getByRole("button", { name: "Hand over" }) as HTMLButtonElement;
const choose = async (name: string) => {
  await dialog().findAllByRole("radio");
  fireEvent.click(radio(name));
};

describe("who answers the conversation", () => {
  test("nothing said while it is the inbox's agent", async () => {
    await renderConversation(stubConversationApi());
    expect(screen.queryByTestId("handover-in-force") === null).toBe(true);
    expect(screen.queryByTestId("handover-in-progress") === null).toBe(true);
  });

  test("another agent: since when, and in whose place", async () => {
    await renderConversation(
      stubConversationApi({
        agentId: "43",
        agentName: "Vendas",
        handover: {
          since: "2026-01-02T15:04:00.000Z",
          requestedBy: "Ana",
          inboxAgent: { id: "41", name: "Atendente" },
        },
      }),
    );
    expect(screen.getByTestId("handover-in-force").textContent).toMatch(
      /^Answering here since .*Jan.*, in place of Atendente$/,
    );
  });

  test("one not over yet is not shown as made, and nobody else can ask", async () => {
    await renderConversation(
      stubConversationApi({
        handoverInProgress: {
          agent: { id: "43", name: "Vendas" },
          requestedBy: "Ana",
          since: "2026-01-02T15:04:00.000Z",
        },
      }),
    );
    expect(screen.getByTestId("handover-in-progress").textContent).toBe(
      "Being handed to Vendas. Chatwoot has not confirmed yet.",
    );
    expect(screen.queryByTestId("handover-in-force") === null).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Hand to another agent",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});

describe("choosing the agent", () => {
  test("the ones that can come first, the others say why and cannot be chosen", async () => {
    await open();
    const rows = (await dialog().findAllByRole("radio")).map((r) => [
      r.closest("label")?.textContent,
      (r as HTMLInputElement).disabled,
    ]);
    expect(rows).toEqual([
      ["Vendas", false],
      ["AtendenteHas it nowThis inbox's agent", true],
      ["DesligadoSwitched off", true],
    ]);
    expect(confirm().disabled).toBe(true);
  });

  for (const [first, says] of [
    [
      "answers-now",
      "The customer is waiting for an answer. Vendas answers as soon as you confirm.",
    ],
    [
      "waits-for-next",
      "No message is waiting for an answer. Vendas answers the customer's next one.",
    ],
    [
      "being-answered",
      "An answer to the customer is already going out. Vendas answers the next message.",
    ],
    [
      "unknown",
      "Chatwoot did not say whether the customer is waiting. If so, Vendas answers as soon as you confirm. If not, it answers the next message.",
    ],
  ] as const)
    test(`before confirming, it says what the agent does first: ${first}`, async () => {
      const stub = await open({}, { first });
      await choose("Vendas");
      expect(dialog().queryByText(says) !== null).toBe(true);
      expect(dialog().queryByText(/leaves the team/) === null).toBe(true);
      expect(stub.handedTo).toEqual([]);
    });

  test("one the team has: it says the conversation leaves the team", async () => {
    await open({ status: "open" }, { withTeam: true });
    await choose("Vendas");
    expect(dialog().queryByText(/leaves the team/) !== null).toBe(true);
  });

  test("none can be chosen: it says why", async () => {
    await open({}, { blocked: "another-bot" });
    await dialog().findByText("Another system's bot has this conversation.");
    expect(dialog().queryAllByRole("radio")).toHaveLength(0);
    expect(confirm().disabled).toBe(true);
  });
});

describe("how it ended", () => {
  for (const [body, says] of [
    [
      { outcome: "handed-over", answersNow: true },
      "Vendas has the conversation and is answering now.",
    ],
    [
      { outcome: "handed-over", answersNow: false },
      "Vendas has the conversation and answers the next message.",
    ],
    [
      { outcome: "taken-over", answersNow: false },
      "Someone took the conversation while it was being handed over, so it stays with them.",
    ],
    [
      { outcome: "in-progress", answersNow: false },
      "Chatwoot has not confirmed yet. The handover goes on in the background, and this page shows when it is done.",
    ],
  ] as const)
    test(`${body.outcome}${body.answersNow ? ", answering" : ""}`, async () => {
      const stub = await open();
      stub.handoverAnswer.body = body;
      await choose("Vendas");
      fireEvent.click(confirm());
      await screen.findByText(says);
      expect(stub.handedTo).toEqual(["43 from agent"]);
      expect(screen.queryByRole("dialog") === null).toBe(true);
    });

  test("refused: the reason stays on the dialog, and the list is read again", async () => {
    const stub = await open();
    await choose("Vendas");
    stub.handoverAnswer = {
      status: 409,
      body: { error: "This agent is switched off." },
    };
    stub.handoverOptions = {
      ...OPTIONS,
      agents: [{ ...AGENTS[2], reason: "off" }],
    };
    fireEvent.click(confirm());
    await dialog().findByText("This agent is switched off.");
    await waitFor(() => {
      if (!radio("Vendas").disabled) throw new Error("not read again yet");
    });
    expect(confirm().disabled).toBe(true);
  });
});

test("refused, and the agent can still be chosen: nothing goes out until it is chosen again", async () => {
  const stub = await open();
  await choose("Vendas");
  stub.handoverAnswer = {
    status: 409,
    body: { error: "This conversation was closed." },
  };
  stub.handoverOptions = { ...OPTIONS, withTeam: true, holder: "closed:9" };
  fireEvent.click(confirm());
  await dialog().findByText("This conversation was closed.");
  await dialog().findAllByRole("radio");
  await waitFor(() => {
    if (confirm().getAttribute("aria-busy") === "true")
      throw new Error("still sending");
  });
  expect(radio("Vendas").checked).toBe(false);
  expect(radio("Vendas").disabled).toBe(false);
  expect(confirm().disabled).toBe(true);
  expect(dialog().queryByText(/leaves the team/) === null).toBe(true);
  fireEvent.click(confirm());
  expect(stub.handedTo).toEqual(["43 from agent"]);
  stub.handoverAnswer = {
    status: 200,
    body: { outcome: "handed-over", answersNow: false },
  };
  await choose("Vendas");
  expect(confirm().disabled).toBe(false);
  fireEvent.click(confirm());
  await screen.findByText(/has the conversation and answers the next/);
  expect(stub.handedTo).toEqual(["43 from agent", "43 from closed:9"]);
});

test("an agent that could not be asked about says so", async () => {
  await open(
    {},
    {
      agents: [
        { ...AGENTS[1], reason: "bot-unreadable" },
        { ...AGENTS[2], reason: "not-checked" },
      ],
    },
  );
  const rows = (await dialog().findAllByRole("radio")).map(
    (r) => r.closest("label")?.textContent,
  );
  expect(rows).toEqual([
    "DesligadoIts Chatwoot bot's token cannot be read: check the server's encryption key",
    "VendasCould not be checked: the server's log says why",
  ]);
});

describe("on the timeline", () => {
  const A = { id: "41", name: "Atendente" };
  const B = { id: "43", name: "Vendas" };
  for (const [record, says] of [
    [
      { result: "handed_over", from: A, to: B, requestedBy: "Ana" },
      "Ana handed the conversation from Atendente to Vendas",
    ],
    [
      { result: "handed_over", from: null, to: B, requestedBy: null },
      "Someone handed the conversation from the team to Vendas",
    ],
    [
      {
        result: "handed_over",
        from: A,
        to: B,
        requestedBy: null,
        requestedByApiKey: true,
      },
      "An API key handed the conversation from Atendente to Vendas",
    ],
    [
      {
        result: "not_made",
        from: null,
        to: B,
        requestedBy: null,
        requestedByApiKey: true,
      },
      "An API key asked to hand the conversation to Vendas, and Chatwoot did not bring it back",
    ],
    [
      { result: "taken_over", from: null, to: B, requestedBy: "Ana" },
      "Ana asked to hand the conversation to Vendas, and someone took it first",
    ],
    [
      { result: "agent_unable", from: null, to: B, requestedBy: "Ana" },
      "Ana asked to hand the conversation to Vendas, which could no longer answer",
    ],
    [
      { result: "given_up", from: null, to: B, requestedBy: "Ana" },
      "Ana asked to hand the conversation to Vendas, and it could not be finished for hours. Check whether the customer was answered",
    ],
    [
      { result: "not_made", from: null, to: B, requestedBy: "Ana" },
      "Ana asked to hand the conversation to Vendas, and Chatwoot did not bring it back",
    ],
  ] as const)
    test(says, async () => {
      await renderConversation(
        stubConversationApi({
          trail: [
            {
              id: "1",
              turnId: "t",
              kind: "handover",
              at: "2026-01-02T15:04:00.000Z",
              handover: { ...record, answersNow: false },
            },
          ],
        }),
      );
      expect((await screen.findByTestId("handover-marker")).textContent).toBe(
        `${says} · ${new Date("2026-01-02T15:04:00.000Z").toLocaleString("en")}·${record.result === "handed_over" ? "✓" : "✗"}`,
      );
    });
});
