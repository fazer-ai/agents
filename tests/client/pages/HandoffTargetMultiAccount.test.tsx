/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { AuthProvider } from "@/client/contexts/AuthContext";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { BehaviorTab } from "@/client/pages/agents/BehaviorTab";
import { EMPTY_CONTACT_AUTH_RULE_FORM } from "@/client/pages/agents/contactAuthRuleForm";
import { readOtherInboxesState } from "@/client/pages/agents/OtherInboxesFields";
import { observationToForm } from "@/client/pages/agents/observationFormState";
import { SERVICE_WINDOW_FORM_DEFAULTS } from "@/client/pages/agents/ServiceWindowTemplates";
import { ToolGrantsEditor } from "@/client/pages/agents/ToolGrantsEditor";
import { readTtsFormState } from "@/client/pages/agents/ttsFormState";

// OPENING A TAB MUST NOT REWRITE A TARGET THE RUNTIME STILL HONORS. Both handoff targets are stored
// with the account they were picked in (`contactAuth.handoffTeamInstanceId`, `handoff.targetInstanceId`),
// and the runtime lets that recorded account decide (`teamTargetUsable` in
// src/modules/chatwoot/webhook.ts, the pinned fallback in src/graph/prepare.ts); counting accounts is
// only the fallback for a value stored without it. These tests assert on the SETTER, not on pixels:
// the write is both the damage and what lights the unsaved dot. Every assertion reduces to a number
// or a boolean BEFORE expect: a failing expectation holding a DOM node serializes a cyclic happy-dom
// tree and stalls the runner.

const realFetch = globalThis.fetch;

interface Account {
  instanceId: string;
  accountId: number;
  accountName: string | null;
}

const ACCOUNT_ONE: Account = {
  instanceId: "1",
  accountId: 2,
  accountName: "Homologação",
};
const ACCOUNT_TWO: Account = {
  instanceId: "2",
  accountId: 1,
  accountName: "Café Exemplo",
};

// `agents-teams` answers with the accounts the agent's bound inboxes live in, and deliberately with
// an EMPTY listing whenever that is more than one: agent and team ids are account-scoped, so there
// is no single account whose names could be offered.
function stubAgentsTeams(
  accounts: Account[],
  inboxesWithoutMembers: Array<{ id: string; name: string }> = [],
  agents: Array<{ id: number; name: string }> = [],
  unreadable: Array<"members" | "teams"> = [],
  responderAccountCount: number = accounts.length,
  pinGaps: Record<string, string[]> = {},
  teams: Array<{ id: number; name: string }> = [],
): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    // The other live reads the tab fires on mount, answered in their real SHAPE rather than with an
    // empty object: a picker that gets `{}` reads `undefined.filter` and takes the whole tree down,
    // and a crashed render is indistinguishable here from a component that decided to write nothing.
    const body = url.pathname.includes("/agents-teams/")
      ? {
          agents,
          teams,
          accounts,
          inboxesWithoutMembers,
          unreadable,
          responderAccountCount,
          pinGaps,
        }
      : url.pathname.includes("/custom-attributes/")
        ? { attributes: [], accountCount: accounts.length }
        : url.pathname.includes("/labels/")
          ? { labels: [], accountCount: accounts.length }
          : url.pathname.includes("/service-window-templates/")
            ? { templates: [] }
            : {};
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

// The same reads, with the agents-teams request itself failing (500): nothing is known about the
// accounts, which must not read as an agent with no inbox bound.
function stubAgentsTeamsFailing(): void {
  stubAgentsTeams([ACCOUNT_ONE]);
  const answered = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.includes("/agents-teams/"))
      return new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    return answered(input, init);
  }) as typeof fetch;
}

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

// ── contact-auth: the team a refused conversation is assigned to ──────────────────────────────

function renderContactAuth(
  handoffTeamId: string,
  handoffTeamInstanceId: string,
): { teamIds: string[] } {
  const noop = () => undefined;
  const teamIds: string[] = [];
  // STATEFUL on purpose. A setter that records and throws the value away leaves the component
  // re-deciding on the same stale props forever, so the "cleared" cases would show an unbounded
  // stream of writes instead of one — and a run that loops is not a run that proved anything.
  function Harness() {
    const [contactAuth, setContactAuth] = useState({
      ...EMPTY_CONTACT_AUTH_RULE_FORM,
      enabled: true,
      url: "https://gate.example.com/authorize",
      credentialRef: "",
      timeoutMs: "5000",
      noticeCooldownSeconds: "60",
      includeMessageText: false,
      denyMessage: "",
      mode: "perMessage",
      grantTtlSeconds: "86400",
      handoffEnabled: true,
      handoffTeamId,
      handoffTeamInstanceId,
      endpointEnabled: false,
      operatorNoteEnabled: true,
    });
    const props: React.ComponentProps<typeof BehaviorTab> &
      Record<string, unknown> = {
      refusals: {
        sttCredential: null,
        ttsCredential: null,
        ttsNormalizeCredential: null,
        ttsFallbackCredential: null,
        visionCredential: null,
        visionExtractionPrompt: null,
        ttsSpokenNoticeText: null,
        ttsTextChoiceNote: null,
        contactAuthCredential: null,
        contactAuthDenyMessage: null,
        memoryCredential: null,
        modelFallbackCredential: null,
        followUpModelCredential: null,
        awayMessage: null,
        followUpSteps: [],
        snoozedFollowUpSteps: [],
      },
      agentId: "1",
      agentName: "Recepção",
      companyName: "Clínica Moreira",
      hours: [],
      businessHoursId: "",
      setBusinessHoursId: noop,
      awayEnabled: false,
      setAwayEnabled: noop,
      awayMessage: "",
      setAwayMessage: noop,
      outOfHours: { action: "answer_at_opening", unconfirmed: false },
      setOutOfHours: noop,
      followUpHoursId: "",
      setFollowUpHoursId: noop,
      debounce: {
        enabled: false,
        windowSeconds: "8",
        maxMessagesPerBurst: "10",
        maxWindowSeconds: "60",
      },
      setDebounce: noop,
      stt: {
        enabled: false,
        provider: "openai",
        model: "",
        language: "pt",
        credentialRef: "",
        baseURL: "",
      },
      setStt: noop,
      sttCredBaseUrl: null,
      contactAuth,
      // The write under test. Recording the team id it is called with is what separates "left alone"
      // from "cleared": the component clears by calling this with an empty pair.
      setContactAuth: (next: unknown) => {
        teamIds.push((next as { handoffTeamId: string }).handoffTeamId);
        setContactAuth(next as typeof contactAuth);
      },
      tts: readTtsFormState(undefined),
      setTts: noop,
      agentModelProvider: "openai",
      agentModelName: "gpt-4o",
      agentModelCredentialRef: "",
      agentModelBaseUrl: "",
      callFloor: null,
      draftPrompt: "",
      ttsNormalizeCredBaseUrl: null,
      split: {
        enabled: false,
        maxChars: "300",
        typingWpm: "200",
        maxDelayMs: "0",
      },
      setSplit: noop,
      signature: {
        enabled: false,
        text: "",
        position: "top" as const,
        frequency: "all" as const,
        separator: "blank" as const,
      },
      setSignature: () => {},
      signatureSeed: { current: null },
      vision: {
        enabled: false,
        provider: "openai",
        model: "",
        credentialRef: "",
        baseURL: "",
        extractionPrompt: "",
        maxOutputTokens: null,
        reasoningEffort: null,
      },
      setVision: noop,
      visionCredBaseUrl: null,
      limits: {
        maxToolCalls: "10",
        maxHistoryTokens: "",
        retrySilence: true,
        maxTurnsPerHour: "60",
        maxProactivePerDay: "10",
        allowJsonReply: false,
      },
      setLimits: noop,
      memory: {
        compactionEnabled: false,
        historyDatesEnabled: true,
        provider: "",
        model: "",
        credentialRef: "",
        baseURL: "",
      },
      setMemory: noop,
      mode: "production",
      observation: observationToForm({}),
      setObservation: noop,
      observationAttempted: false,
      memoryCredBaseUrl: null,
      modelFallback: {
        provider: "",
        model: "",
        credentialRef: "",
        baseURL: "",
        timeoutSeconds: "",
      },
      setModelFallback: noop,
      modelFallbackCredBaseUrl: null,
      // A SUPERSET of what this tree's component reads: the two editions do not carry the same props,
      // and the extras are absorbed by the `Record<string, unknown>` half of the annotation. Annotated
      // rather than cast on purpose — a cast would also absorb a prop the component REQUIRES and this
      // bag omits, turning it into a render-time TypeError instead of a tsc error.
      observability: {
        logToolValues: false,
        fullDetail: false,
        fullDetailUntil: null,
        fullDetailRetentionDays: null,
      },
      savedObservability: {
        logToolValues: false,
        fullDetail: false,
        fullDetailUntil: null,
        fullDetailRetentionDays: null,
      },
      langfuseSendContent: false,
      setObservability: noop,
      sendImage: { allowedHosts: "" },
      takeover: { onHumanReply: true },
      otherInboxes: readOtherInboxesState({}),
      setOtherInboxes: noop,
      setTakeover: noop,
      conversationNotes: { toolsUsed: "off", errors: "off" },
      readReceipt: { mode: "on_read" },
      setConversationNotes: noop,
      setReadReceipt: noop,
      setSendImage: noop,
      resolveConversation: { assignLabels: [] },
      setResolveConversation: noop,
      conversationPriority: { instructions: "", allowed: [] },
      setConversationPriority: noop,
      attributeContext: { conversation: [], contact: [], task: [] },
      contactFields: { context: [], writable: [] },
      setContactFields: () => {},
      setAttributeContext: noop,
      serviceWindow: { ...SERVICE_WINDOW_FORM_DEFAULTS, enabled: false },
      setServiceWindow: noop,
      followUp: { enabled: false, steps: [], pauseWhileAppointment: false },
      setFollowUp: noop,
      snoozedFollowUp: { enabled: false, signature: false, cadences: [] },
      setSnoozedFollowUp: noop,
      followUpModel: {
        provider: "",
        model: "",
        credentialRef: "",
        baseURL: "",
      },
      setFollowUpModel: noop,
      followUpModelCredBaseUrl: null,
      redirectSuppressesFollowUp: false,
      onScheduleSaved: noop,
      dirty: false,
      saving: false,
      onSave: noop,
      onDiscard: noop,
      onOpenPlayground: noop,
    };
    return <BehaviorTab {...props} />;
  }
  render(
    <MemoryRouter>
      <Harness />
    </MemoryRouter>,
  );
  return { teamIds };
}

// The listing has to have LANDED before the absence of a write means anything: at mount there is no
// data yet and every variant looks quiet. Waits on a call the stub always answers, then lets the
// effects that react to it run.
async function settle(): Promise<void> {
  await waitFor(() => {
    expect(document.body.textContent !== null).toBe(true);
  });
  await new Promise((r) => setTimeout(r, 30));
}

describe("contact-auth handoff team, on an agent serving several accounts", () => {
  test("a team recorded in an account the agent still serves is left alone", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { teamIds } = renderContactAuth("1", "2");
    await settle();
    expect(teamIds.length).toBe(0);
  });

  test("a team recorded in an account the agent no longer serves is cleared", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { teamIds } = renderContactAuth("1", "9");
    await settle();
    expect(teamIds).toEqual([""]);
  });

  test("a legacy team with no account recorded is cleared once there are several", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { teamIds } = renderContactAuth("1", "");
    await settle();
    expect(teamIds).toEqual([""]);
  });

  // One live account, plus a binding in another account to an inbox Chatwoot deleted: the listing
  // offers one account, but the runtime counts both bindings and skips a team saved without its
  // account. The picker judges it the way the runtime will, and clears it.
  test("a legacy team is judged by the accounts the runtime counts, a deleted inbox's included", async () => {
    stubAgentsTeams([ACCOUNT_TWO], [], [], [], 2);
    const { teamIds } = renderContactAuth("1", "");
    await settle();
    expect(teamIds).toEqual([""]);
  });

  test("a legacy team is kept while the agent serves exactly one account", async () => {
    stubAgentsTeams([ACCOUNT_TWO]);
    const { teamIds } = renderContactAuth("1", "");
    await settle();
    expect(teamIds.length).toBe(0);
  });

  // No inbox bound (or the read failed) says nothing about the target, and must not cost the
  // operator their choice: an agent configured before its first binding would otherwise lose it.
  test("no accounts at all is not evidence, and clears nothing", async () => {
    stubAgentsTeams([]);
    const { teamIds } = renderContactAuth("1", "2");
    await settle();
    expect(teamIds.length).toBe(0);
  });
});

// The contact-auth picker reads its list through the same hook as the handoff picker, so a list
// Chatwoot did not return and a request that failed are said here too, never shown as an empty
// configuration or as an agent with no inbox.
describe("contact-auth team list that could not be trusted", () => {
  const teamsUnreadable =
    /did not return the teams just now|não devolveu os times agora/i;
  const loadFailed =
    /Could not load the agents and teams from Chatwoot|Não foi possível carregar os agentes e times do Chatwoot/i;
  const attach =
    /Attach this agent to at least one inbox|Vincule este agente a ao menos uma caixa/i;

  test("teams Chatwoot refused are said, and a saved team is kept", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [], ["teams"]);
    const { teamIds } = renderContactAuth("7", "1");
    await settle();
    expect(screen.queryAllByText(teamsUnreadable).length).toBe(1);
    expect(teamIds.length).toBe(0);
  });

  test("a failed request says the list could not be loaded, not to attach an inbox", async () => {
    stubAgentsTeamsFailing();
    const { teamIds } = renderContactAuth("7", "1");
    await settle();
    expect(screen.queryAllByText(loadFailed).length).toBe(1);
    expect(screen.queryAllByText(attach).length).toBe(0);
    expect(teamIds.length).toBe(0);
  });

  test("a listed team shows no warning", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [], [], 1, {}, [
      { id: 7, name: "Suporte" },
    ]);
    renderContactAuth("7", "1");
    await settle();
    expect(screen.queryAllByText(teamsUnreadable).length).toBe(0);
    expect(screen.queryAllByText(loadFailed).length).toBe(0);
  });

  // Answers in one account, observes another: a legacy team (no account recorded) is kept, as the
  // runtime counts answered accounts only, and the hint describes that rule instead of naming an
  // account it does not have.
  test("a legacy team kept by the responder count names no account", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO], [], [], [], 1);
    const { teamIds } = renderContactAuth("7", "");
    await settle();
    expect(teamIds.length).toBe(0);
    expect(screen.queryAllByText(/#undefined/).length).toBe(0);
    expect(
      screen.queryAllByText(
        /stored without its account and is applied because this agent answers inboxes in only one account|gravado sem a conta e é aplicado porque este agente responde caixas em uma conta só/i,
      ).length,
    ).toBe(1);
  });
});

// ── handoff_to_human: the pinned agent or team ───────────────────────────────────────────────

const { NATIVE_TOOL_NAMES, RAG_TOOL_NAMES } = await import(
  "@/graph/tools/catalog"
);

const CATALOG = {
  native: NATIVE_TOOL_NAMES.map((n) => ({ name: n })),
  rag: RAG_TOOL_NAMES.map((n) => ({ name: n })),
  toolDefinitions: [],
  mcpConnections: [],
  dataTables: [],
  integrationInstances: [],
  knowledgeBases: [],
  codeTools: [],
  documentTemplates: [],
};

function renderPinned(
  targetInstanceId: number | null,
  target = "team:1",
  mode = "pinned",
): {
  modes: string[];
  instanceIds: Array<number | null>;
} {
  const noop = () => undefined;
  const modes: string[] = [];
  const instanceIds: Array<number | null> = [];
  // Stateful for the same reason the contact-auth harness is: a discarded write leaves the editor
  // deciding again on the same stale props.
  function Harness() {
    const [handoff, setHandoff] = useState({
      mode,
      target,
      targetInstanceId,
      instructions: "",
      destinations: [],
      destinationsInstanceId: null,
    });
    return (
      <ToolGrantsEditor
        agentId="1"
        refusals={{
          handoffInstructions: null,
          kanbanInstructions: null,
          attributeInstructions: null,
          labelInstructions: null,
          updateKanbanInstructions: null,
          priorityInstructions: null,
        }}
        catalog={CATALOG as never}
        // No explicit NATIVE row ⇒ every native tool is granted, handoff_to_human included, which is
        // what makes the editor fetch the account listing at all.
        grants={[]}
        onChange={noop}
        onCatalogChange={noop}
        transferWithSummary={false}
        setTransferWithSummary={noop}
        handoff={handoff}
        setHandoff={
          ((update: unknown) => {
            const next =
              typeof update === "function"
                ? (update as (h: typeof handoff) => typeof handoff)(handoff)
                : (update as typeof handoff);
            modes.push(next.mode);
            instanceIds.push(next.targetInstanceId);
            setHandoff(next);
          }) as never
        }
        kanbanInstructions=""
        setKanbanInstructions={noop}
        kanbanRequireBasis={false}
        setKanbanRequireBasis={noop}
        customAttributeInstructions=""
        crossInboxCase={{
          targetInboxId: "",
          targetInstanceId: "",
          originLabel: "",
          caseLabels: [],
          caseAttributeKey: "",
          mergeContacts: false,
          resolveOrigin: false,
          subjectTemplate: "",
          openingTemplate: "",
          noteTemplate: "",
          carryMode: "off",
          carryFileTypes: ["image", "file"],
          carryMaxFiles: 10,
        }}
        setCrossInboxCase={noop}
        sendImage={{ allowedHosts: "" }}
        setSendImage={noop}
        resolveConversation={{ assignLabels: [] }}
        setResolveConversation={noop}
        conversationPriority={{ instructions: "", allowed: [] }}
        setConversationPriority={noop}
        setCustomAttributeInstructions={noop}
        labelInstructions=""
        protectedLabels=""
        setProtectedLabels={noop}
        allowedLabels=""
        setAllowedLabels={noop}
        outsideAllowedLabels="refuse"
        setOutsideAllowedLabels={noop}
        labelRemoval="any"
        setLabelRemoval={noop}
        writableAttributes={{ conversation: [], contact: [], task: [] }}
        setWritableAttributes={noop}
        setLabelInstructions={noop}
        updateKanbanTaskInstructions=""
        setUpdateKanbanTaskInstructions={noop}
        mcpTools={{}}
        setMcpTools={noop}
        mcpInstructions={{}}
        setMcpInstructions={noop}
        mcpCollapsed={{}}
        setMcpCollapsed={noop}
        integrationCollapsed={{}}
        setIntegrationCollapsed={noop}
      />
    );
  }
  render(
    <MemoryRouter>
      <ThemeProvider>
        <AuthProvider>
          <ToastProvider>
            <Harness />
          </ToastProvider>
        </AuthProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
  return { modes, instanceIds };
}

describe("pinned handoff target, on an agent serving several accounts", () => {
  test("a target recorded in an account the agent still serves stays pinned", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { modes } = renderPinned(2);
    await settle();
    expect(modes.length).toBe(0);
  });

  test("a target recorded in an account the agent no longer serves falls back", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { modes } = renderPinned(9);
    await settle();
    expect(modes.includes("agent_choice")).toBe(true);
  });

  test("a legacy target with no account recorded falls back once there are several", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { modes } = renderPinned(null);
    await settle();
    expect(modes.includes("agent_choice")).toBe(true);
  });

  test("a legacy target is kept while the agent serves exactly one account", async () => {
    stubAgentsTeams([ACCOUNT_TWO]);
    const { modes } = renderPinned(null);
    await settle();
    expect(modes.length).toBe(0);
  });

  test("no accounts at all is not evidence, and switches nothing", async () => {
    stubAgentsTeams([]);
    const { modes } = renderPinned(2);
    await settle();
    expect(modes.length).toBe(0);
  });

  // The mode menu stays enabled while `pinned` is in force, so the value already selected can be
  // clicked. `Dropdown` fires onChange for the current value too (no equality guard in `onSelect`),
  // with a `pinnedInstanceId` that is null wherever the picker cannot offer targets; that click must
  // not erase the target it names.
  test("re-picking the mode already in force keeps the target", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO]);
    const { modes, instanceIds } = renderPinned(2);
    await settle();
    // The handoff config is behind its card's Settings chevron, and it is the FIRST configurable
    // native card on the page (kanban and the attribute/label ones follow it).
    const gears = screen.getAllByLabelText(/^settings$|^configurações$/i);
    fireEvent.click(gears[0] as HTMLElement);
    // The label text belongs to both the FormField's <label> and the picker's own aria-label, so the
    // button is what has to be clicked, not whichever one the query happens to return first.
    const labelled = await screen.findAllByLabelText(
      /who receives the handoff|quem recebe a transferência/i,
    );
    const trigger = labelled.find((el) => el.tagName === "BUTTON");
    fireEvent.keyDown(trigger as HTMLElement, { key: "Enter" });
    // The label also appears on the closed trigger (it IS the current value), so the one to click is
    // the menu item.
    const labels = await screen.findAllByText(
      /^a specific agent or team$|^um agente ou time específico$/i,
    );
    const item = labels
      .map((el) => el.closest('[role="menuitem"]'))
      .find((el): el is HTMLElement => el !== null);
    const menuOpened = item !== undefined;
    if (item) fireEvent.click(item);
    await settle();
    // NOTE: the click has to have REACHED the handler for the absence of damage to mean anything:
    // an interaction that silently did nothing would satisfy both assertions below. Radix opens its
    // menu on keydown, not on a bare click.
    expect(menuOpened).toBe(true);
    expect(modes.includes("agent_choice")).toBe(false);
    expect(instanceIds.includes(null)).toBe(false);
  });
});

// An inbox nobody is a member of gives the handoff nobody to land on: the settings say so, naming
// the inbox, and point at Chatwoot, where members are added.
describe("an inbox with no members", () => {
  const openHandoffSettings = async () => {
    await settle();
    const gears = screen.getAllByLabelText(/^settings$|^configurações$/i);
    fireEvent.click(gears[0] as HTMLElement);
    await settle();
  };
  const hint =
    /have no members in Chatwoot: Caixa vazia\.|não têm membros no Chatwoot: Caixa vazia\./i;

  test("is named in the handoff settings", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [{ id: "4", name: "Caixa vazia" }]);
    renderPinned(1);
    await openHandoffSettings();
    expect(screen.queryAllByText(hint).length).toBe(1);
  });

  // A team handoff from such an inbox sets the team and assigns nobody (Chatwoot picks a team's
  // assignee among the inbox's members), so the warning says that, and nothing asks to connect a
  // Chatwoot that is connected.
  test("separates direct assignment from a team handoff, and does not ask to connect Chatwoot", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [{ id: "4", name: "Caixa vazia" }]);
    renderPinned(1);
    await openHandoffSettings();
    expect(
      screen.queryAllByText(
        /no agent is offered for their conversations, and a handoff to a team sets the team without assigning anyone in it|nenhum agente é oferecido para as conversas delas, e uma transferência para um time define o time sem atribuir ninguém dele/i,
      ).length,
    ).toBe(1);
    expect(
      screen.queryAllByText(/Connect a Chatwoot|Conecte uma instância/i).length,
    ).toBe(0);
  });

  test("no hint when every inbox has members", async () => {
    stubAgentsTeams([ACCOUNT_ONE], []);
    renderPinned(1);
    await openHandoffSettings();
    expect(
      screen.queryAllByText(/no members in Chatwoot|não têm membros/i).length,
    ).toBe(0);
  });
});

describe("a saved agent the listing no longer offers", () => {
  const openHandoffSettings = async () => {
    await settle();
    const gears = screen.getAllByLabelText(/^settings$|^configurações$/i);
    fireEvent.click(gears[0] as HTMLElement);
    await settle();
  };
  // The pin is still assigned at runtime, but the agent may be gone from the account too, so the
  // warning says transfers still TRY to assign them, never that they reach them. It says nothing
  // about seeing the conversations: a Chatwoot administrator sees them without being a member.
  const warning =
    /saved agent is not a member of this agent's inboxes in Chatwoot, or left the account\. Transfers still try to assign them\.|agente salvo não é membro das caixas deste agente no Chatwoot, ou saiu da conta\. As transferências continuam tentando atribuir a ele\./i;

  test("is shown as unavailable, with a warning to pick another", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [{ id: 9, name: "Maria" }]);
    renderPinned(1, "agent:1");
    await openHandoffSettings();
    expect(
      screen.queryAllByText(/Unavailable \(#1\)|Indisponível \(#1\)/i).length,
    ).toBe(1);
    expect(screen.queryAllByText(warning).length).toBe(1);
  });

  // Chatwoot did not return the members: the saved agent cannot be judged, so it is kept as saved,
  // not called unavailable, and the list says it is incomplete.
  test("is kept as saved when Chatwoot did not return the members", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [], ["members"]);
    renderPinned(1, "agent:1");
    await openHandoffSettings();
    expect(screen.queryAllByText(/Saved \(#1\)|Salvo \(#1\)/i).length).toBe(1);
    expect(
      screen.queryAllByText(/Unavailable \(#1\)|Indisponível \(#1\)/i).length,
    ).toBe(0);
    expect(screen.queryAllByText(warning).length).toBe(0);
    // A 404 is one of the reasons (an inbox deleted in Chatwoot), so the warning names the action.
    expect(
      screen.queryAllByText(
        /did not return every list of inbox members and teams for this agent.*remove it in the Channels tab|não devolveu agora todas as listas de membros das caixas e de times deste agente.*remova-a na aba Canais/i,
      ).length,
    ).toBe(1);
  });

  // Bruno is a member of one of this agent's inboxes, not the other: pinned, he still gets the other
  // inbox's transfers without seeing them, so that inbox is named next to the pin.
  test("a pin outside some of the inboxes names them", async () => {
    const gaps =
      /not a member of these inboxes in Chatwoot: Instagram\. Transfers from their conversations still try to assign them\.$|não é membro destas caixas no Chatwoot: Instagram\. As transferências das conversas delas continuam tentando atribuir a ele\.$/i;
    stubAgentsTeams(
      [ACCOUNT_ONE],
      [],
      [
        { id: 9, name: "Maria" },
        { id: 10, name: "Bruno" },
      ],
      [],
      1,
      { "10": ["Instagram"] },
    );
    renderPinned(1, "agent:10");
    await openHandoffSettings();
    expect(screen.queryAllByText(gaps).length).toBe(1);
    cleanup();
    renderPinned(1, "agent:9");
    await openHandoffSettings();
    expect(screen.queryAllByText(gaps).length).toBe(0);
  });

  // Under "Let the AI choose", a list Chatwoot did not return is said too.
  test("a failed read is said under Let the AI choose as well", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [], ["members"]);
    renderPinned(1, "", "agent_choice");
    await openHandoffSettings();
    expect(
      screen.queryAllByText(
        /did not return every list of inbox members and teams for this agent.*remove it in the Channels tab|não devolveu agora todas as listas de membros das caixas e de times deste agente.*remova-a na aba Canais/i,
      ).length,
    ).toBe(1);
  });

  // With several accounts no list is offered, but a member read that failed is still said: the
  // inboxes without members named above may be more than those.
  test("a failed read is said under Let the AI choose with several accounts too", async () => {
    stubAgentsTeams([ACCOUNT_ONE, ACCOUNT_TWO], [], [], ["members"]);
    renderPinned(null, "", "agent_choice");
    await openHandoffSettings();
    expect(
      screen.queryAllByText(
        /did not return every list of inbox members and teams for this agent.*remove it in the Channels tab|não devolveu agora todas as listas de membros das caixas e de times deste agente.*remova-a na aba Canais/i,
      ).length,
    ).toBe(1);
  });

  // The warning is one for every mode, not one per picker: under Chatwoot routing, with several
  // accounts and an empty inbox named, a member read that failed still says the named inboxes may
  // not be all, and it says so once.
  test("a failed read is said once in every mode", async () => {
    const empty = [{ id: "7", name: "Instagram" }];
    for (const [accounts, mode] of [
      [[ACCOUNT_ONE, ACCOUNT_TWO], "route"],
      [[ACCOUNT_ONE], "route"],
      [[ACCOUNT_ONE], "agent_choice"],
      [[ACCOUNT_ONE], "pinned"],
    ] as const) {
      stubAgentsTeams([...accounts], empty, [], ["members"]);
      renderPinned(accounts.length === 1 ? 1 : null, "", mode);
      await openHandoffSettings();
      expect(
        screen.queryAllByText(
          /did not return every list of inbox members and teams for this agent.*remove it in the Channels tab|não devolveu agora todas as listas de membros das caixas e de times deste agente.*remova-a na aba Canais/i,
        ).length,
      ).toBe(1);
      cleanup();
    }
  });

  // The request itself failed: the editor says the list could not be loaded, and does not tell an
  // operator whose agent has inboxes to attach one.
  test("a failed request says the list could not be loaded, not to attach an inbox", async () => {
    for (const mode of ["agent_choice", "route"]) {
      stubAgentsTeamsFailing();
      renderPinned(null, "", mode);
      await openHandoffSettings();
      expect(
        screen.queryAllByText(
          /Could not load the agents and teams from Chatwoot|Não foi possível carregar os agentes e times do Chatwoot/i,
        ).length,
      ).toBe(1);
      expect(
        screen.queryAllByText(
          /Attach this agent to at least one inbox|Vincule este agente a ao menos uma caixa/i,
        ).length,
      ).toBe(0);
      cleanup();
    }
  });

  test("a saved member shows no warning", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [{ id: 9, name: "Maria" }]);
    renderPinned(1, "agent:9");
    await openHandoffSettings();
    expect(screen.queryAllByText(warning).length).toBe(0);
  });
});

// A connected account whose inboxes have no member and which has no team offers nothing to pin:
// "A specific agent or team" is not offered as a new choice (it would save `pinned` with no target),
// and the editor says why. A pin already saved stays selectable.
describe("pinning with nothing to choose", () => {
  // `before` reads the screen with the settings open and the menu still closed, where the only
  // place the reason can be is the line under the mode, not the disabled item's own hint.
  async function pinnedMenuItem(
    before: () => void = () => undefined,
  ): Promise<HTMLElement | undefined> {
    await settle();
    const gears = screen.getAllByLabelText(/^settings$|^configurações$/i);
    fireEvent.click(gears[0] as HTMLElement);
    await settle();
    before();
    const labelled = await screen.findAllByLabelText(
      /who receives the handoff|quem recebe a transferência/i,
    );
    const trigger = labelled.find((el) => el.tagName === "BUTTON");
    fireEvent.keyDown(trigger as HTMLElement, { key: "Enter" });
    const labels = await screen.findAllByText(
      /^a specific agent or team$|^um agente ou time específico$/i,
    );
    return labels
      .map((el) => el.closest('[role="menuitem"], [aria-disabled="true"]'))
      .find((el): el is HTMLElement => el !== null);
  }
  const noTargets =
    /No member of this agent's inboxes and no team to choose from|Não há membro nas caixas deste agente nem time para escolher/i;

  test("is not offered as a new choice, and says why", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [{ id: "4", name: "Caixa vazia" }]);
    const { modes } = renderPinned(null, "", "route");
    const item = await pinnedMenuItem(() =>
      expect(screen.queryAllByText(noTargets).length).toBe(1),
    );
    expect(item).toBeDefined();
    expect(item?.getAttribute("aria-disabled")).not.toBeNull();
    if (item) fireEvent.click(item);
    await settle();
    expect(modes.includes("pinned")).toBe(false);
  });

  test("is offered once there is someone to choose", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [], [{ id: 9, name: "Maria" }]);
    renderPinned(null, "", "route");
    const item = await pinnedMenuItem();
    expect(item?.getAttribute("aria-disabled")).toBeNull();
    expect(screen.queryAllByText(noTargets).length).toBe(0);
  });

  test("a pin already saved stays selectable", async () => {
    stubAgentsTeams([ACCOUNT_ONE], [{ id: "4", name: "Caixa vazia" }]);
    const { modes } = renderPinned(1, "agent:1");
    const item = await pinnedMenuItem();
    expect(item?.getAttribute("aria-disabled")).toBeNull();
    expect(modes.length).toBe(0);
  });
});
