/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { HandoffDestinationsFields } from "@/client/pages/agents/HandoffDestinationsFields";
import {
  handoffDestinationsState,
  serializeHandoff,
} from "@/client/pages/agents/handoffFormState";
import type { HandoffUiState } from "@/client/pages/agents/types";

// The console half of the closed handoff list: ticking destinations in the Tools tab, and the
// round trip between the stored block and the editor's state. Assertions reduce to plain values
// before expect (a failing expectation holding a DOM node stalls the runner).

afterEach(cleanup);

const BASE: HandoffUiState = {
  mode: "agent_choice",
  target: "",
  targetInstanceId: null,
  instructions: "",
  destinations: [],
  destinationsInstanceId: null,
};

const TEAMS = [
  { id: 11, name: "Sales" },
  { id: 12, name: "Support" },
  { id: 13, name: "Billing" },
];
const AGENTS = [{ id: 7, name: "Ana" }];

function mount(initial: HandoffUiState, instanceId: number | null = 5) {
  let current = initial;
  function Host() {
    const [h, setH] = useState(initial);
    current = h;
    return (
      <HandoffDestinationsFields
        handoff={h}
        setHandoff={setH}
        teams={TEAMS}
        agents={AGENTS}
        instanceId={instanceId}
      />
    );
  }
  render(<Host />);
  return () => current;
}

const box = (name: string) =>
  screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });
const on = (name: string) => box(name).getAttribute("aria-checked") === "true";
const DEFAULT_LABEL =
  "If the AI picks none, or one off the list, the conversation goes to";
const defaultField = () => screen.getByRole("button", { name: DEFAULT_LABEL });
// The default is one Dropdown under the list: opened as a pointer opens it, then an item picked.
function pickDefault(name: string) {
  fireEvent.pointerDown(defaultField(), { button: 0, ctrlKey: false });
  const menu = screen.getByRole("menu");
  fireEvent.click(
    within(menu).getByRole("menuitem", { name: new RegExp(`^${name}`) }),
  );
}

describe("ticking destinations", () => {
  test("every team and inbox member is offered, none ticked", () => {
    mount(BASE);
    const cards = screen.getAllByRole("checkbox");
    expect(cards.map((c) => (c.textContent ?? "").trim())).toEqual([
      "SalesTeam",
      "SupportTeam",
      "BillingTeam",
      "AnaAgent",
    ]);
    expect(cards.map((c) => c.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "false",
      "false",
    ]);
    expect(
      screen.queryAllByRole("button", { name: DEFAULT_LABEL }).length,
    ).toBe(0);
  });

  test("ticked items carry a description and one default, saved with the account", () => {
    const state = mount(BASE);
    fireEvent.click(box("Sales"));
    fireEvent.click(box("Ana"));
    fireEvent.change(screen.getByLabelText("When to send here (Sales)"), {
      target: { value: "quotes" },
    });
    pickDefault("Ana");
    pickDefault("Sales");
    expect(serializeHandoff(state())).toEqual({
      mode: "agent_choice",
      targetAgentId: null,
      targetTeamId: null,
      targetInstanceId: null,
      instructions: null,
      destinationsInstanceId: 5,
      destinations: [
        {
          kind: "team",
          id: 11,
          name: "Sales",
          description: "quotes",
          isDefault: true,
        },
        {
          kind: "agent",
          id: 7,
          name: "Ana",
          description: null,
          isDefault: false,
        },
      ],
    });
  });

  test("unticking everything saves no list and no account", () => {
    const state = mount({
      ...BASE,
      destinations: [
        {
          kind: "team",
          id: 11,
          name: "Sales",
          description: "",
          isDefault: true,
        },
      ],
      destinationsInstanceId: 5,
    });
    fireEvent.click(box("Sales"));
    const out = serializeHandoff(state());
    expect([out.destinations.length, out.destinationsInstanceId]).toEqual([
      0,
      null,
    ]);
  });

  test("a saved destination the listing no longer has is shown and can be unticked", () => {
    const state = mount({
      ...BASE,
      destinations: [
        {
          kind: "team",
          id: 99,
          name: "Gone",
          description: "",
          isDefault: false,
        },
      ],
      destinationsInstanceId: 5,
    });
    expect(
      screen.getByText("Not in this agent's Chatwoot list").textContent,
    ).toBe("Not in this agent's Chatwoot list");
    fireEvent.click(box("Gone"));
    expect(state().destinations.length).toBe(0);
  });

  test("a list saved in another account matches nothing here and blocks new ticks", () => {
    mount(
      {
        ...BASE,
        destinations: [
          {
            kind: "team",
            id: 11,
            name: "Old sales",
            description: "",
            isDefault: false,
          },
        ],
        destinationsInstanceId: 9,
      },
      5,
    );
    expect(on("Old sales")).toBe(true);
    expect((box("Support") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the description inside a selected card", () => {
  test("it is labelled, sits in the card, and a click in it keeps the card selected", () => {
    const state = mount(BASE);
    expect(screen.queryAllByText("When to send here").length).toBe(0);
    fireEvent.click(box("Sales"));
    const field = screen.getByLabelText("When to send here (Sales)");
    const card = box("Sales");
    expect([
      screen.getAllByText("When to send here").length,
      card.contains(field),
      card.parentElement?.contains(field),
    ]).toEqual([1, false, true]);
    fireEvent.click(field);
    fireEvent.change(field, { target: { value: "quotes" } });
    expect([on("Sales"), state().destinations[0]?.description]).toEqual([
      true,
      "quotes",
    ]);
  });
});

describe("the default under the list", () => {
  test("it offers Chatwoot routing and the selected destinations only", () => {
    mount(BASE);
    fireEvent.click(box("Sales"));
    fireEvent.click(box("Ana"));
    expect(defaultField().textContent).toContain("Chatwoot routing");
    fireEvent.pointerDown(defaultField(), { button: 0, ctrlKey: false });
    const items = within(screen.getByRole("menu"))
      .getAllByRole("menuitem")
      .map((m) => (m.textContent ?? "").trim());
    expect(items).toEqual(["Chatwoot routing", "SalesTeam", "AnaAgent"]);
  });

  test("deselecting the default puts the choice back on Chatwoot routing", () => {
    const state = mount(BASE);
    fireEvent.click(box("Sales"));
    fireEvent.click(box("Support"));
    pickDefault("Support");
    expect(state().destinations.map((d) => d.isDefault)).toEqual([false, true]);
    fireEvent.click(box("Support"));
    expect([
      state().destinations.map((d) => d.isDefault),
      defaultField().textContent?.includes("Chatwoot routing"),
    ]).toEqual([[false], true]);
  });

  test("picking Chatwoot routing leaves no default", () => {
    const state = mount(BASE);
    fireEvent.click(box("Sales"));
    pickDefault("Sales");
    pickDefault("Chatwoot routing");
    expect(state().destinations.map((d) => d.isDefault)).toEqual([false]);
  });

  test("the help under the list does not repeat where an unnamed call goes", () => {
    mount(BASE);
    const said = (re: RegExp) => screen.queryAllByText(re).length;
    expect(said(/With none selected, it sees/)).toBe(1);
    fireEvent.click(box("Sales"));
    expect([
      said(/The AI sees only the selected destinations/),
      said(/goes to the default|Chatwoot routing\./),
    ]).toEqual([1, 0]);
  });
});

describe("the account a saved list belongs to", () => {
  const OTHER: HandoffUiState = {
    ...BASE,
    destinations: [
      {
        kind: "team",
        id: 11,
        name: "Old sales",
        description: "",
        isDefault: true,
      },
      {
        kind: "team",
        id: 12,
        name: "Old support",
        description: "",
        isDefault: false,
      },
    ],
    destinationsInstanceId: 9,
  };

  test("editing a list saved in another account keeps that account", () => {
    const state = mount(OTHER, 5);
    fireEvent.change(screen.getByLabelText("When to send here (Old support)"), {
      target: { value: "defects" },
    });
    fireEvent.click(box("Old sales"));
    expect([
      state().destinations.length,
      state().destinationsInstanceId,
    ]).toEqual([1, 9]);
  });

  test("a list started from nothing takes this listing's account", () => {
    const state = mount({ ...BASE, destinationsInstanceId: 9 }, 5);
    fireEvent.click(box("Support"));
    expect(state().destinationsInstanceId).toBe(5);
  });
});

describe("the stored block and the editor state", () => {
  test("a list is read only in agent_choice, with its account", () => {
    const stored = {
      mode: "agent_choice",
      targetInstanceId: 6,
      destinationsInstanceId: 5,
      destinations: [{ kind: "team", id: 11, name: "Sales", isDefault: true }],
    };
    expect(handoffDestinationsState(stored)).toEqual({
      destinations: [
        {
          kind: "team",
          id: 11,
          name: "Sales",
          description: "",
          isDefault: true,
        },
      ],
      destinationsInstanceId: 5,
    });
    expect(handoffDestinationsState({ ...stored, mode: "pinned" })).toEqual({
      destinations: [],
      destinationsInstanceId: null,
    });
  });

  test("another mode saves no list, and a pin keeps its own account", () => {
    const h: HandoffUiState = {
      ...BASE,
      mode: "pinned",
      target: "team:13",
      targetInstanceId: 5,
      destinations: [
        {
          kind: "team",
          id: 11,
          name: "Sales",
          description: "",
          isDefault: true,
        },
      ],
      destinationsInstanceId: 5,
    };
    const out = serializeHandoff(h);
    expect([
      out.destinations.length,
      out.targetTeamId,
      out.targetInstanceId,
    ]).toEqual([0, 13, 5]);
  });
});
