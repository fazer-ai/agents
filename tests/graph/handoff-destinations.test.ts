import { describe, expect, test } from "bun:test";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { toGeminiTools } from "@/graph/gemini-tools";
import type { HandoffDestinationReporter } from "@/graph/tools/catalog";
import { buildNativeTools } from "@/graph/tools/native";
import {
  assertSettingsClosedValues,
  InvalidSettingsValueError,
} from "@/modules/agents/service";
import {
  BEHAVIOR_PATCH_SHAPE,
  BLOCK_REFINEMENTS,
} from "@/modules/agents/settings-schema";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  HANDOFF_DEFAULTS,
  HANDOFF_DESTINATIONS_MAX,
  type HandoffConfig,
  type HandoffDestination,
  handoffDestinationsFor,
  readHandoffConfig,
} from "@/modules/handoff/settings";

// The operator's closed list of destinations for "Let the AI choose": what the model is offered, where
// each kind of call goes, and how the saved list is read and written.

const SALES: HandoffDestination = {
  kind: "team",
  id: 11,
  name: "Sales",
  description: "quotes, prices, purchases",
  isDefault: true,
};
const SUPPORT: HandoffDestination = {
  kind: "team",
  id: 12,
  name: "Support",
  description: "defects, how-to questions",
  isDefault: false,
};
const ANA: HandoffDestination = {
  kind: "agent",
  id: 7,
  name: "Ana",
  description: "her own accounts",
  isDefault: false,
};

function chatwoot() {
  const calls: Array<[string, unknown[]]> = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, args]);
      return {};
    };
  const client = {
    sendPrivateNote: rec("sendPrivateNote"),
    toggleStatus: rec("toggleStatus"),
    assignToAgent: rec("assignToAgent"),
    assignTeam: rec("assignTeam"),
    listInboxMembers: rec("listInboxMembers"),
    listTeams: rec("listTeams"),
  } as unknown as ChatwootClient;
  return { client, calls };
}

const agentChoice: HandoffConfig = {
  ...HANDOFF_DEFAULTS,
  mode: "agent_choice",
};

function handoffTool(opts: {
  destinations?: HandoffDestination[];
  client: ChatwootClient;
  onHandoffDestination?: HandoffDestinationReporter;
  extra?: Record<string, unknown>;
}) {
  const tool = buildNativeTools({
    ...opts.extra,
    client: opts.client,
    conversationId: 31,
    handoff: { ...agentChoice, destinations: opts.destinations ?? [] },
    handoffTargets: {
      agents: [
        { id: 7, name: "Ana" },
        { id: 8, name: "Bruno" },
      ],
      teams: [
        { id: 11, name: "Sales" },
        { id: 12, name: "Support" },
        { id: 13, name: "Billing" },
      ],
    },
    ...(opts.destinations ? { handoffDestinations: opts.destinations } : {}),
    ...(opts.onHandoffDestination
      ? { onHandoffDestination: opts.onHandoffDestination }
      : {}),
  }).find((t) => t.name === "handoff_to_human");
  if (!tool) throw new Error("handoff_to_human not built");
  return tool;
}

function assignTo(
  tool: ReturnType<typeof handoffTool>,
): Record<string, unknown> {
  const params = convertToOpenAITool(tool).function.parameters as {
    properties: Record<string, Record<string, unknown>>;
  };
  return params.properties.assignTo ?? {};
}

const without = (calls: Array<[string, unknown[]]>) =>
  calls.filter(([n]) => n !== "toggleStatus");

describe("what the model is offered", () => {
  test("with a list, assignTo is an enum of exactly its names, and each description is in the tool's", () => {
    const { client } = chatwoot();
    const tool = handoffTool({ client, destinations: [SALES, SUPPORT] });
    expect(assignTo(tool).enum).toEqual(["Sales", "Support"]);
    expect(tool.description).toContain("quotes, prices, purchases");
    expect(tool.description).toContain("defects, how-to questions");
    expect(tool.description).toContain(
      '<destination name="Sales" default="true">',
    );
    expect(tool.description).not.toContain("Billing");
    expect(tool.description).not.toContain("Bruno");
    expect(tool.description).toContain(
      "Omit it and the conversation goes to Sales.",
    );
  });

  // Gemini receives the schema through its own converter, and the enum is the only thing that keeps
  // its choice on the list.
  test("the enum also reaches Gemini's declaration", () => {
    const { client } = chatwoot();
    const tool = handoffTool({ client, destinations: [SALES, SUPPORT] });
    const [entry] = toGeminiTools([tool]) as Array<{
      functionDeclarations?: Array<{
        parametersJsonSchema?: {
          properties: Record<string, { enum?: string[] }>;
        };
      }>;
    }>;
    const params = entry?.functionDeclarations?.[0]?.parametersJsonSchema;
    expect(params?.properties.assignTo?.enum).toEqual(["Sales", "Support"]);
  });

  test("with no list, assignTo is free text and the live list is offered", () => {
    const { client } = chatwoot();
    const tool = handoffTool({ client });
    expect(assignTo(tool).enum).toBeUndefined();
    expect(assignTo(tool).type).toBe("string");
    expect(tool.description).toContain("<handoff_targets>");
    expect(tool.description).toContain("<team>Billing</team>");
    expect(tool.description).toContain("<agent>Bruno</agent>");
  });

  test("with no default, the description says an omitted name goes to default routing", () => {
    const { client } = chatwoot();
    const tool = handoffTool({
      client,
      destinations: [{ ...SALES, isDefault: false }, SUPPORT],
    });
    expect(tool.description).toContain(
      "Omit it and the conversation goes to default routing.",
    );
    expect(tool.description).not.toContain('default="true"');
  });
});

describe("where a call goes with the list", () => {
  async function handOff(
    destinations: HandoffDestination[],
    args: Record<string, unknown>,
    noteFails = false,
    more: {
      assignFails?: boolean;
      withdrawnAfterAssign?: boolean;
      sideEffects?: unknown[];
    } = {},
  ) {
    const { client, calls } = chatwoot();
    const c = client as unknown as Record<string, unknown>;
    if (noteFails)
      c.sendPrivateNote = async () => {
        throw new Error("note refused");
      };
    if (more.assignFails)
      c.assignTeam = async () => {
        throw new Error("team refused");
      };
    const extra: Record<string, unknown> = {};
    if (more.withdrawnAfterAssign)
      extra.stillWanted = async () =>
        !calls.some(([n]) => n.startsWith("assign"));
    if (more.sideEffects)
      extra.onSideEffectError = (e: { phase: string }) =>
        more.sideEffects?.push(e.phase);
    const reports: Array<Parameters<HandoffDestinationReporter>[0]> = [];
    const tool = handoffTool({
      client,
      destinations,
      onHandoffDestination: (r) => reports.push(r),
      extra,
    });
    const out = String(await tool.invoke({ customerMessage: "", ...args }));
    return { calls: without(calls), reports, out };
  }

  test("a listed team is assigned, and the default is not", async () => {
    const r = await handOff([SALES, SUPPORT], { assignTo: "Support" });
    expect(r.calls).toEqual([["assignTeam", [31, 12]]]);
    expect(r.reports).toEqual([
      {
        asked: "Support",
        outcome: "chosen",
        destination: { kind: "team", id: 12, name: "Support" },
      },
    ]);
    expect(r.out).toContain("Assigned to Support.");
  });

  test("a listed agent is assigned as an agent", async () => {
    const r = await handOff([SALES, ANA], { assignTo: "ana" });
    expect(r.calls).toEqual([["assignToAgent", [31, 7]]]);
    expect(r.reports[0]?.outcome).toBe("chosen");
  });

  test("a name off the list goes to the default, with a note, and the name is reported", async () => {
    const r = await handOff([SALES, SUPPORT], { assignTo: "Bruno" });
    expect(
      r.calls.map(([n, a]) => [n, n === "sendPrivateNote" ? a[0] : a]),
    ).toEqual([
      ["assignTeam", [31, 11]],
      ["sendPrivateNote", 31],
    ]);
    expect(String(r.calls[1]?.[1][1])).toContain('"Bruno"');
    expect(r.reports).toEqual([
      {
        asked: "Bruno",
        outcome: "fallback",
        destination: { kind: "team", id: 11, name: "Sales" },
      },
    ]);
    expect(r.out).toContain(
      "not one of the destinations; sent to the default, Sales.",
    );
  });

  test("a note that fails still leaves the conversation with the default, and is logged", async () => {
    const sideEffects: unknown[] = [];
    const r = await handOff([SALES, SUPPORT], { assignTo: "Bruno" }, true, {
      sideEffects,
    });
    expect(r.calls).toEqual([["assignTeam", [31, 11]]]);
    expect(sideEffects).toEqual(["destination_note"]);
    expect(r.out).toContain(
      "not one of the destinations; sent to the default, Sales.",
    );
  });

  test("an assignment Chatwoot refuses is not reported as where the conversation went", async () => {
    const sideEffects: unknown[] = [];
    const r = await handOff([SALES, SUPPORT], { assignTo: "Support" }, false, {
      assignFails: true,
      sideEffects,
    });
    expect([r.reports, sideEffects]).toEqual([[], ["assign"]]);
  });

  test("a run called off during the assignment posts no note after it", async () => {
    const r = await handOff([SALES, SUPPORT], { assignTo: "Bruno" }, false, {
      withdrawnAfterAssign: true,
    });
    expect(r.calls).toEqual([["assignTeam", [31, 11]]]);
  });

  test("a list that left nothing for this conversation offers no name and assigns nothing", async () => {
    const { client, calls } = chatwoot();
    const tool = handoffTool({ client, destinations: [] });
    expect(assignTo(tool).enum).toBeUndefined();
    expect(tool.description).not.toContain("<handoff_targets>");
    await tool.invoke({ customerMessage: "" });
    expect(without(calls)).toEqual([]);
  });

  test("a name passed anyway with nothing left is noted as not offered, and assigns nothing", async () => {
    const { client, calls } = chatwoot();
    const tool = handoffTool({ client, destinations: [] });
    await tool.invoke({ customerMessage: "", assignTo: "Ana" });
    const notes = without(calls);
    expect(notes.map(([n]) => n)).toEqual(["sendPrivateNote"]);
    expect(String(notes[0]?.[1][1])).toContain(
      "não está entre os destinos oferecidos nesta conversa",
    );
  });

  test("no name goes to the default, with no note", async () => {
    const r = await handOff(
      [SUPPORT, { ...SALES, isDefault: false }, { ...ANA, isDefault: true }],
      {},
    );
    expect(r.calls).toEqual([["assignToAgent", [31, 7]]]);
    expect(r.reports).toEqual([
      {
        asked: null,
        outcome: "fallback",
        destination: { kind: "agent", id: 7, name: "Ana" },
      },
    ]);
  });

  test("a name off the list with no default assigns nothing, says so, and is reported", async () => {
    const r = await handOff([{ ...SALES, isDefault: false }, SUPPORT], {
      assignTo: "Billing",
    });
    expect(r.calls.map(([n]) => n)).toEqual(["sendPrivateNote"]);
    expect(r.reports).toEqual([
      { asked: "Billing", outcome: "routing", destination: null },
    ]);
    expect(r.out).toContain("left for default routing");
  });

  test("no name and no default leaves it to Chatwoot routing", async () => {
    const r = await handOff([{ ...SALES, isDefault: false }, SUPPORT], {});
    expect(r.calls).toEqual([]);
    expect(r.reports).toEqual([
      { asked: null, outcome: "routing", destination: null },
    ]);
  });

  // The list is the whole offer: a real team the live list would have resolved is not assigned.
  test("a team that is only on the live list is not assigned", async () => {
    const r = await handOff([SALES, SUPPORT], { assignTo: "Billing" });
    expect(r.calls.some(([n, a]) => n === "assignTeam" && a[1] === 13)).toBe(
      false,
    );
  });
});

describe("reading the saved list", () => {
  const read = (destinations: unknown, extra: Record<string, unknown> = {}) =>
    readHandoffConfig({
      handoff: { mode: "agent_choice", destinations, ...extra },
    });

  test("a malformed item, a repeated target or name, and a second default are dropped", () => {
    const hc = read([
      {
        kind: "team",
        id: 11,
        name: " Sales ",
        description: "  x ",
        isDefault: true,
      },
      { kind: "team", id: 11, name: "Other" },
      { kind: "agent", id: 7, name: "sales" },
      { kind: "team", id: 12, name: "Support", isDefault: true },
      { kind: "group", id: 13, name: "Billing" },
      { kind: "team", id: 0, name: "Zero" },
      { kind: "team", id: 14, name: "  " },
      "nope",
    ]);
    expect(hc.destinations).toEqual([
      {
        kind: "team",
        id: 11,
        name: "Sales",
        description: "x",
        isDefault: true,
      },
      {
        kind: "team",
        id: 12,
        name: "Support",
        description: null,
        isDefault: false,
      },
    ]);
  });

  test(`at most ${HANDOFF_DESTINATIONS_MAX} are kept`, () => {
    const many = Array.from(
      { length: HANDOFF_DESTINATIONS_MAX + 5 },
      (_, i) => ({
        kind: "team",
        id: i + 1,
        name: `T${i + 1}`,
      }),
    );
    expect(read(many).destinations).toHaveLength(HANDOFF_DESTINATIONS_MAX);
  });

  test("absent or not a list reads as no list", () => {
    expect(
      readHandoffConfig({ handoff: { mode: "agent_choice" } }).destinations,
    ).toEqual([]);
    expect(read({ kind: "team" }).destinations).toEqual([]);
  });

  // [mode, saved account, turn's instance, applies]
  const table: Array<[string, number | null, bigint, boolean]> = [
    ["agent_choice", 5, 5n, true],
    ["agent_choice", 5, 6n, false],
    ["agent_choice", null, 6n, false],
    ["agent_choice", null, 0n, false],
    ["agent_choice", 5, 0n, true],
    ["pinned", 5, 5n, false],
    ["route", 5, 5n, false],
  ];
  for (const [mode, account, instance, applies] of table) {
    test(`${mode}, saved in ${account}, on instance ${instance}: ${applies ? "the list" : "no list"}`, () => {
      const hc = readHandoffConfig({
        handoff: {
          mode,
          destinationsInstanceId: account,
          destinations: [{ kind: "team", id: 11, name: "Sales" }],
        },
      });
      expect(handoffDestinationsFor(hc, instance) !== null).toBe(applies);
    });
  }

  test("a pin moved to another account does not carry the list there", () => {
    const hc = readHandoffConfig({
      handoff: {
        mode: "agent_choice",
        targetInstanceId: 6,
        destinationsInstanceId: 5,
        destinations: [{ kind: "team", id: 11, name: "Sales" }],
      },
    });
    expect([
      handoffDestinationsFor(hc, 5n) !== null,
      handoffDestinationsFor(hc, 6n) !== null,
    ]).toEqual([true, false]);
  });

  test("an empty saved list offers the live list", () => {
    expect(handoffDestinationsFor(read([]), 5n)).toBeNull();
  });
});

describe("writing the list (REST and MCP share the schema)", () => {
  const parse = (destinations: unknown) =>
    BEHAVIOR_PATCH_SHAPE.handoff.safeParse({
      mode: "agent_choice",
      destinationsInstanceId: 5,
      destinations,
    });
  // The field shapes and the block refinement, each on its own, as the boundary asks them.
  const paths = (destinations: unknown) => {
    const block = {
      mode: "agent_choice",
      destinationsInstanceId: 5,
      destinations,
    };
    const r = parse(destinations);
    const refined = BLOCK_REFINEMENTS.handoff?.safeParse(block);
    return [
      ...new Set([
        ...(r.success ? [] : r.error.issues.map((i) => i.path.join("."))),
        ...(refined && !refined.success
          ? refined.error.issues.map((i) => i.path.join("."))
          : []),
      ]),
    ];
  };

  test("a valid list is accepted", () => {
    expect(
      parse([
        {
          kind: "team",
          id: 11,
          name: "Sales",
          description: "quotes",
          isDefault: true,
        },
        { kind: "agent", id: 7, name: "Ana", description: null },
      ]).success,
    ).toBe(true);
  });

  test("an item with no target is refused at its field", () => {
    expect(paths([{ name: "Sales" }])).toEqual([
      "destinations.0.kind",
      "destinations.0.id",
    ]);
  });

  test("two defaults, a repeated target and a repeated name are refused", () => {
    expect(
      paths([
        { kind: "team", id: 11, name: "Sales", isDefault: true },
        { kind: "team", id: 12, name: "SALES", isDefault: true },
        { kind: "team", id: 11, name: "Other" },
      ]),
    ).toEqual([
      "destinations.1.name",
      "destinations.1.isDefault",
      "destinations.2.id",
    ]);
  });

  test("a blank name or description is refused", () => {
    expect(
      paths([{ kind: "team", id: 11, name: " ", description: "  " }]),
    ).toEqual(["destinations.0.name", "destinations.0.description"]);
  });

  test(`more than ${HANDOFF_DESTINATIONS_MAX} are refused`, () => {
    const many = Array.from(
      { length: HANDOFF_DESTINATIONS_MAX + 1 },
      (_, i) => ({
        kind: "team",
        id: i + 1,
        name: `T${i + 1}`,
      }),
    );
    expect(paths(many)).toEqual(["destinations"]);
  });
});

describe("the write boundary judges what a write changed", () => {
  const SALES_ITEM = { kind: "team", id: 11, name: "Sales", isDefault: true };
  const SUPPORT_ITEM = { kind: "team", id: 12, name: "Support" };
  const write = (handoff: Record<string, unknown>, stored?: unknown) => {
    try {
      assertSettingsClosedValues(
        { handoff },
        stored === undefined ? undefined : { handoff: stored },
      );
      return null;
    } catch (e) {
      return e instanceof InvalidSettingsValueError ? e.message : String(e);
    }
  };
  const block = (
    destinations: unknown[],
    destinationsInstanceId: unknown = 5,
  ) => ({
    mode: "agent_choice",
    destinationsInstanceId,
    destinations,
  });

  test("a valid list with its account is accepted, and an unchanged one too", () => {
    const ok = block([SALES_ITEM, SUPPORT_ITEM]);
    expect([write(ok), write(ok, ok)]).toEqual([null, null]);
  });

  test("a new item with only a name is refused at its target", () => {
    const stored = block([SALES_ITEM]);
    expect(write(block([SALES_ITEM, { name: "Billing" }]), stored)).toContain(
      "settings.handoff.destinations.1.kind",
    );
  });

  test("making another item the default while the old one stays is refused", () => {
    const stored = block([SUPPORT_ITEM, SALES_ITEM]);
    const next = block([{ ...SUPPORT_ITEM, isDefault: true }, SALES_ITEM]);
    expect(write(next, stored)).toContain(
      "settings.handoff.destinations.1.isDefault",
    );
  });

  test("a new item without a name is refused at its name", () => {
    const stored = block([SALES_ITEM]);
    expect(
      write(block([SALES_ITEM, { kind: "team", id: 12 }]), stored),
    ).toContain("settings.handoff.destinations.1.name");
  });

  test("a list without the account it was picked in is refused", () => {
    expect(write(block([SALES_ITEM], null))).toContain(
      "settings.handoff.destinationsInstanceId",
    );
  });
});
