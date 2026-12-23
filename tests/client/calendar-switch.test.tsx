/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { useModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import { CalendarSwitchModal } from "@/client/pages/resources/CalendarSwitch";
import { IntegrationEditModal } from "@/client/pages/resources/IntegrationEditModal";

// What the editor of a Google Calendar integration says about its type, and the way to the other one.

const realFetch = globalThis.fetch;
const posts: { url: string; body: unknown }[] = [];
const reviews: (string | null)[] = [];
let plan: Record<string, unknown> = {};
let refusal: { status: number; message: string } | null = null;
let held: Promise<Record<string, unknown>> | null = null;
let onPost: (() => { status: number; message: string } | null) | null = null;
let type = "GOOGLE_CALENDAR";

const entry = (catalogType: string, over: object = {}) => ({
  catalogType,
  label: catalogType,
  description: "",
  supportsInbound: false,
  inboundAuthStrategies: [],
  tools: [],
  ...over,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String((input as Request).url ?? input);
  if (url.includes("/switch")) {
    let no = refusal;
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      no = onPost?.() ?? null;
    } else reviews.push(new URL(url, "http://x").searchParams.get("to"));
    if (held && url.includes("/instances/A/"))
      return json({ plan: await held });
    return no
      ? json({ error: no.message, message: no.message }, no.status)
      : json({ plan });
  }
  if (url.includes("/integrations/catalog"))
    return json({
      catalog: [
        entry("GOOGLE_CALENDAR_MCP"),
        entry("GOOGLE_CALENDAR", {
          legacy: true,
          replacedBy: "GOOGLE_CALENDAR_MCP",
        }),
      ],
    });
  if (url.includes("/integrations/instances/"))
    return json({
      integration: {
        id: "9",
        catalogType: type,
        name: "Agenda",
        credentialRef: null,
        enabled: true,
        config: {},
        inboundAuthStrategy: "NONE",
        inboundSecretRef: null,
        contentRetentionDays: null,
        inboundUrl: null,
        routeTokenStatus: "absent",
      },
    });
  return json(url.includes("/vault") ? { entries: [] } : { tools: [] });
}) as unknown as typeof globalThis.fetch;

afterEach(() => {
  cleanup();
  posts.length = 0;
  reviews.length = 0;
  refusal = null;
  onPost = null;
  held = null;
  type = "GOOGLE_CALENDAR";
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const base = {
  to: "GOOGLE_CALENDAR_MCP",
  integrations: [{ id: "9", name: "Agenda", credentialId: null }],
  agents: [],
  missingApproval: [],
  unreadableCalendars: [],
  bookingsWithoutCustomer: 0,
  cancelledStillBlocking: 0,
};

const saved: unknown[] = [];
function Harness() {
  const modal = useModalController<{ id?: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: open once, on mount
  useEffect(() => {
    modal.open({ id: "9" });
  }, []);
  return (
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <IntegrationEditModal modal={modal} onSaved={(s) => saved.push(s)} />
      </ToastProvider>
    </TooltipPrimitive.Provider>
  );
}
const text = () => document.body.textContent ?? "";
const button = (name: string) => screen.findByRole("button", { name });

test("a legacy one shows the notice and what the switch brings, and switches", async () => {
  plan = {
    ...base,
    integrations: [
      { id: "9", name: "Agenda", credentialId: null },
      { id: "10", name: "Sala 2", credentialId: null },
    ],
    agents: [{ id: "1", name: "Bia" }],
    unreadableCalendars: [{ calendarId: "x", label: "Feriados" }],
    bookingsWithoutCustomer: 3,
  };
  render(<Harness />);
  const go = await button("Switch to the new integration");
  expect(text()).toContain("February 1, 2027");
  fireEvent.click(go);
  const confirm = await button("Switch");
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  for (const said of [
    "Agents that use it: Bia.",
    "Agenda, Sala 2",
    "Feriados",
    "will not find for the customer: 3",
  ])
    expect(text()).toContain(said);
  fireEvent.click(confirm);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toEqual({
    to: "GOOGLE_CALENDAR_MCP",
    confirmed: false,
  });
  expect(reviews).toEqual(["GOOGLE_CALENDAR_MCP"]);
  await waitFor(() => expect(saved).toHaveLength(1));
});

test("a missing write permission is one confirmation, naming who lacks it", async () => {
  plan = {
    ...base,
    missingApproval: [
      { id: "9", name: "Agenda", credentialId: null },
      { id: "10", name: "Sala 2", credentialId: null },
    ],
  };
  render(<Harness />);
  fireEvent.click(await button("Switch to the new integration"));
  const anyway = await button("Switch anyway");
  expect(text()).toContain("was not given for: Agenda, Sala 2");
  fireEvent.click(anyway);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toEqual({
    to: "GOOGLE_CALENDAR_MCP",
    confirmed: true,
  });
});

test("a refusal takes the place of the plan, and a new review clears it", async () => {
  refusal = { status: 409, message: "mark the OAuth client" };
  plan = base;
  render(<Harness />);
  fireEvent.click(await button("Switch to the new integration"));
  const retry = await button("Retry");
  expect(text()).toContain("mark the OAuth client");
  expect(screen.queryByRole("button", { name: "Switch" })).toBeNull();
  refusal = null;
  fireEvent.click(retry);
  const confirm = await button("Switch");
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  onPost = () => ({ status: 409, message: "changed while reviewing" });
  fireEvent.click(confirm);
  await button("Retry");
  expect(text()).toContain("changed while reviewing");
});

test("the new one offers the way back with no notice, and an unsaved change blocks the switch", async () => {
  type = "GOOGLE_CALENDAR_MCP";
  render(<Harness />);
  const back = await button("Go back to the legacy integration");
  expect(text()).not.toContain("February 1, 2027");
  expect(back.hasAttribute("disabled")).toBe(false);
  fireEvent.change(await screen.findByDisplayValue("Agenda"), {
    target: { value: "Agenda 2" },
  });
  expect(back.hasAttribute("disabled")).toBe(true);
  expect(text()).toContain("Save or discard your changes");
});

test("the way back says how many cancelled appointments keep their time closed, and what to do", async () => {
  type = "GOOGLE_CALENDAR_MCP";
  plan = { ...base, to: "GOOGLE_CALENDAR", cancelledStillBlocking: 2 };
  render(<Harness />);
  fireEvent.click(await button("Go back to the legacy integration"));
  const confirm = await button("Switch");
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  expect(text()).toContain("time on the others: 2.");
  expect(text()).toContain("moves to another calendar in Google");
  expect(text()).toContain("delete these events in Google Calendar");
  expect(reviews).toEqual(["GOOGLE_CALENDAR"]);
});

test("only the way back says that an appointment the team moves is left to the team", async () => {
  render(<Harness />);
  fireEvent.click(await button("Switch to the new integration"));
  const confirm = await button("Switch");
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  expect(text()).not.toContain("moves to another calendar in Google");
});

test("a review that answers after its integration was closed does not fill the next one", async () => {
  let answer: (p: Record<string, unknown>) => void = () => {};
  held = new Promise((done) => {
    answer = done;
  });
  plan = { ...base, agents: [{ id: "2", name: "Agent of B" }] };
  let modal: ReturnType<
    typeof useModalController<{ id: string; toMcp: boolean }>
  > | null = null;
  function Two() {
    modal = useModalController<{ id: string; toMcp: boolean }>();
    return (
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <CalendarSwitchModal modal={modal} onSwitched={() => {}} />
        </ToastProvider>
      </TooltipPrimitive.Provider>
    );
  }
  render(<Two />);
  act(() => modal?.open({ id: "A", toMcp: true }));
  await waitFor(() => expect(reviews).toHaveLength(1));
  act(() => modal?.close());
  act(() => modal?.open({ id: "B", toMcp: true }));
  await waitFor(() => expect(text()).toContain("Agent of B"));
  await act(async () => {
    answer({ ...base, agents: [{ id: "1", name: "Agent of A" }] });
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(text()).toContain("Agent of B");
  expect(text()).not.toContain("Agent of A");
});
