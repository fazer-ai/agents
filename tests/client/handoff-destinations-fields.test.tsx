/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

describe("ticking destinations", () => {
  test("every team and inbox member is offered, none ticked", () => {
    mount(BASE);
    const names = screen
      .getAllByRole("checkbox")
      .map((c) => (c.closest("label")?.textContent ?? "").trim());
    expect(names).toEqual([
      "SalesTeam",
      "SupportTeam",
      "BillingTeam",
      "AnaAgent",
    ]);
    expect(
      screen
        .getAllByRole("checkbox")
        .map((c) => (c as HTMLInputElement).checked),
    ).toEqual([false, false, false, false]);
  });

  test("ticked items carry a description and one default, saved with the account", () => {
    const state = mount(BASE);
    fireEvent.click(box("Sales"));
    fireEvent.click(box("Ana"));
    fireEvent.change(screen.getByLabelText("When to send to Sales"), {
      target: { value: "quotes" },
    });
    const defaults = () => screen.getAllByRole("checkbox", { name: "Default" });
    fireEvent.click(defaults()[1] as HTMLElement);
    fireEvent.click(defaults()[0] as HTMLElement);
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
    expect((box("Old sales") as HTMLInputElement).checked).toBe(true);
    expect((box("Support") as HTMLInputElement).disabled).toBe(true);
  });
});

describe("the help under the list", () => {
  test("one sentence says what the list does, and it follows the default", () => {
    mount(BASE);
    const said = (re: RegExp) => screen.queryAllByText(re).length;
    expect([
      said(/With none ticked, it sees/),
      said(/goes to the default/),
    ]).toEqual([1, 0]);
    fireEvent.click(box("Sales"));
    expect([said(/Chatwoot routing/), said(/goes to the default/)]).toEqual([
      1, 0,
    ]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Default" }));
    expect([said(/Chatwoot routing/), said(/goes to the default/)]).toEqual([
      0, 1,
    ]);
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
    fireEvent.change(screen.getByLabelText("When to send to Old support"), {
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
