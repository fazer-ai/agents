/// <reference lib="dom" />

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { useChatwootTargets } from "@/client/hooks/useChatwootTargets";
import { ProactiveMessagesTab } from "@/client/pages/agents/ProactiveMessagesTab";
import { fetchTracker } from "@/tests/utils/fetch-settle";
import { withI18n } from "../utils/i18n";

// What a read of the list that lands late, fails, or comes back without an inbox's templates does to
// the proactive messages on screen: the cards, the open form and the next Edit.

const fetches = fetchTracker();
const realFetch = globalThis.fetch;
const REV = (n: number) => `2026-12-20T10:00:0${n}.000Z`;

type Stored = Record<string, unknown> & { id: string; name: string };
const message = (id: string, over: Record<string, unknown> = {}): Stored => ({
  id,
  agentId: "1",
  key: `aviso_${id}`,
  name: `Aviso ${id}`,
  inboxId: "3",
  inboxSupportsTemplates: true,
  inboxContent: "template",
  canSend: true,
  text: null,
  description: "",
  template: {
    name: "aviso",
    language: "pt_BR",
    category: "UTILITY",
    bodyFields: ["nome"],
    headerFields: [],
    buttonFields: [""],
  },
  options: [{ index: 0, text: "Confirmar", behavior: { type: "agent" } }],
  answerWindowHours: 24,
  createdAt: REV(0),
  updatedAt: REV(1),
  ...over,
});
const template = (name: string) => ({
  name,
  language: "pt_BR",
  category: "UTILITY",
  parameterFormat: "NAMED",
  header: null,
  body: "Oi {{nome}}",
  buttons: [{ type: "QUICK_REPLY", text: "Confirmar", url: null }],
  examples: { header: [], body: [], buttons: [] },
});
const inbox = (id: string, templates: string[] | null) => ({
  id,
  name: `Inbox ${id}`,
  supportsTemplates: true,
  content: "template",
  textReach: null,
  banRisk: false,
  templates: (templates ?? []).map(template),
  templatesRead: templates !== null,
});

type Reply = { body: unknown; status?: number };
let stored: Stored[] = [];
let inboxes: ReturnType<typeof inbox>[] = [];
let integrations: string[] = [];
let integrationsStatus = 200;
let dispatches: string[] = [];
let dispatchesStatus = 200;
let addressStatus = 200;
let addressToken = "";
// The reads of the list, in the order asked, each answered by the test while `hold` is on.
let hold = false;
let lists: Array<(r: Reply) => void> = [];
let onWrite: (id: string, body: Record<string, unknown>) => Reply;

const listed = (...all: Stored[]): Reply => ({
  body: { proactiveMessages: all },
});
const DOWN: Reply = { body: { error: "list is down" }, status: 500 };

beforeEach(() => {
  stored = [message("7")];
  inboxes = [inbox("3", ["aviso", "outro"])];
  integrations = [];
  integrationsStatus = 200;
  dispatches = [];
  dispatchesStatus = 200;
  addressStatus = 200;
  addressToken = "";
  hold = false;
  lists = [];
  onWrite = () => ({
    body: { error: "changed", field: "expectedUpdatedAt" },
    status: 409,
  });
  const answer = async (url: URL, init?: RequestInit): Promise<Reply> => {
    const path = url.pathname;
    const id = path.split("/").at(-1) as string;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "DELETE") {
      stored = stored.filter((m) => m.id !== id);
      return { body: { ok: true } };
    }
    if (method !== "GET") return onWrite(id, JSON.parse(String(init?.body)));
    if (path.endsWith("/proactive-messages")) {
      if (hold) return new Promise((resolve) => lists.push(resolve));
      return listed(...stored);
    }
    if (path.endsWith("/proactive-messages/inboxes"))
      return { body: { inboxes } };
    if (path.endsWith("/dispatches"))
      return {
        status: dispatchesStatus,
        body: {
          dispatches: dispatches.map((eventId) => ({
            id: eventId,
            eventId,
            status: "sent",
            reason: null,
            createdAt: REV(1),
          })),
        },
      };
    if (path.includes("/proactive-messages/")) {
      const one = stored.find((m) => m.id === id);
      return one
        ? { body: { proactiveMessage: one } }
        : { body: { error: "gone" }, status: 404 };
    }
    if (path.endsWith("/integrations/instances"))
      return {
        status: integrationsStatus,
        body: {
          instances: integrations.map((i) => ({
            id: i,
            name: `Integração ${i}`,
            catalogType: "GENERIC",
          })),
        },
      };
    if (path.includes("/integrations/instances/"))
      return {
        status: addressStatus,
        body: {
          integration: { inboundUrl: `https://receptor/${id}${addressToken}` },
        },
      };
    if (path.includes("/agents-teams/"))
      return {
        body: {
          agents: [],
          accounts: [],
          teams: [
            {
              id: Number(url.searchParams.get("inboxId")),
              name: `Time do inbox ${url.searchParams.get("inboxId")}`,
            },
          ],
        },
      };
    return { body: { tools: [], labels: [], accountCount: 1 } };
  };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetches.track(
      (async () => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        const { body, status = 200 } = await answer(url, init);
        return new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      })(),
    )) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  fetches.reset();
});

const button = (name: string, at = 0) =>
  screen.getAllByRole("button", { name })[at] as HTMLButtonElement;
const field = (label: RegExp | string) =>
  screen.getByLabelText(label) as HTMLInputElement;
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const offered = (label: RegExp | string) =>
  [...(field(label) as unknown as HTMLSelectElement).options].map(
    (o) => o.textContent,
  );

function mount() {
  return render(
    withI18n(
      <MemoryRouter>
        <ToastProvider>
          <ProactiveMessagesTab agentId="1" />
        </ToastProvider>
      </MemoryRouter>,
    ),
  );
}

async function open() {
  mount();
  await screen.findAllByRole("button", { name: "Edit" });
  await fetches.settled();
}

async function release(at: number, reply: Reply) {
  await act(async () => lists[at]?.(reply));
}

// Someone else's save, then mine refused, with the read of the list it asks for held.
async function refusedWithTheReadHeld() {
  await open();
  fireEvent.click(button("Edit"));
  await fetches.settled();
  stored = [
    message("7", { name: "Nome deles", updatedAt: REV(5) }),
    ...stored.slice(1),
  ];
  hold = true;
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await waitFor(() => expect(button("Cancel").disabled).toBe(false));
  expect(lists).toHaveLength(1);
}

test("Edit before the list is read again after a refusal opens the stored version", async () => {
  await refusedWithTheReadHeld();
  fireEvent.click(button("Cancel"));
  fireEvent.click(button("Edit"));
  // No form on the revision that was refused, and none else started while theirs is on its way.
  expect(screen.queryByLabelText(/^Name/)).toBeNull();
  expect(button("New proactive message").disabled).toBe(true);
  await waitFor(() => expect(field(/^Name/).value).toBe("Nome deles"));
});

test("Edit after the read a refusal asked for has failed still opens the stored version", async () => {
  await refusedWithTheReadHeld();
  fireEvent.click(button("Cancel"));
  await release(0, DOWN);
  await screen.findByText("list is down");
  fireEvent.click(button("Edit"));
  await waitFor(() => expect(field(/^Name/).value).toBe("Nome deles"));
});

test("a stored version that cannot be read is said on screen with no form open", async () => {
  await refusedWithTheReadHeld();
  fireEvent.click(button("Cancel"));
  stored = [];
  fireEvent.click(button("Edit"));
  await screen.findByText("gone");
  expect(screen.queryByLabelText(/^Name/)).toBeNull();
  expect(button("Edit").disabled).toBe(false);
});

test("the version Reload brought is on the list even when the list cannot be read again", async () => {
  await refusedWithTheReadHeld();
  fireEvent.click(button("Reload"));
  await waitFor(() => expect(field(/^Name/).value).toBe("Nome deles"));
  fireEvent.click(button("Cancel"));
  await release(0, DOWN);
  await release(1, DOWN);
  await screen.findByText("list is down");
  expect(screen.queryByText("Aviso 7")).toBeNull();
  fireEvent.click(button("Edit"));
  expect(field(/^Name/).value).toBe("Nome deles");
});

test("an older read that fails late neither shows its error nor ends the loading of a newer one", async () => {
  hold = true;
  const view = mount();
  await waitFor(() => expect(lists).toHaveLength(1));
  view.rerender(
    withI18n(
      <MemoryRouter>
        <ToastProvider>
          <ProactiveMessagesTab agentId="2" />
        </ToastProvider>
      </MemoryRouter>,
    ),
  );
  await waitFor(() => expect(lists).toHaveLength(2));
  await release(0, DOWN);
  await fetches.settled();
  expect(screen.queryByText("list is down")).toBeNull();
  expect(screen.getByText("Loading…")).toBeTruthy();
  await release(1, listed(message("7")));
  await screen.findByText("Aviso 7");
  expect(screen.queryByText("Loading…")).toBeNull();
});

test("an inbox whose templates cannot be read again keeps the open form's template, variables and options", async () => {
  await open();
  fireEvent.click(button("Edit"));
  type(/^Variable/, "primeiro_nome");
  inboxes = [inbox("3", null)];
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await screen.findByText(/^The inbox's templates could not be read/);
  await fetches.settled();
  expect(field(/^Approved template/).value).toBe("aviso\u0000pt_BR");
  expect(field(/^Variable/).value).toBe("primeiro_nome");
  expect(field("What a tap does").value).toBe("agent");
  // Failing twice in a row loses nothing either.
  fireEvent.click(button("Save"));
  await fetches.settled();
  expect(offered(/^Approved template/)).toContain("outro (pt_BR)");
  // Once Chatwoot answers, what it answers is what is offered.
  inboxes = [inbox("3", ["aviso", "novo"])];
  fireEvent.click(button("Save"));
  await waitFor(() =>
    expect(offered(/^Approved template/)).toContain("novo (pt_BR)"),
  );
  expect(offered(/^Approved template/)).not.toContain("outro (pt_BR)");
});

test("an inbox that did not answer is never given another inbox's templates", async () => {
  inboxes = [inbox("3", ["aviso"]), inbox("4", null)];
  await open();
  fireEvent.click(button("Edit"));
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await fetches.settled();
  type(/^Inbox/, "4");
  expect(offered(/^Approved template/)).toEqual(["Pick a template"]);
});

test("the hand-over teams are asked for and offered by the inbox picked", async () => {
  const action = {
    type: "action",
    tool: { kind: "http", id: "1" },
    args: {},
    handoffTeamId: null,
    labels: [],
    resolve: false,
    retry: { enabled: false, attempts: 3, windowSeconds: 60 },
    onFailure: { labels: [], handoffTeamId: null },
    reply: { success: "ok", failure: "não", field: null },
  };
  stored = [
    message("7", {
      options: [{ index: 0, text: "Confirmar", behavior: action }],
    }),
  ];
  inboxes = [inbox("3", ["aviso"]), inbox("4", ["aviso"])];
  await open();
  fireEvent.click(button("Edit"));
  await waitFor(() =>
    expect(offered("Hand over to a team")).toEqual([
      "No hand-over",
      "Time do inbox 3",
    ]),
  );
  type(/^Inbox/, "4");
  type(/^Approved template/, "aviso\u0000pt_BR");
  type("What a tap does", "action");
  await waitFor(() =>
    expect(offered("Hand over to a team when it fails")).toEqual([
      "No hand-over",
      "Time do inbox 4",
    ]),
  );
});

const cards = () => screen.getAllByLabelText("Integration");

async function withSecondIntegrationPicked() {
  stored = [message("7"), message("8")];
  integrations = ["1", "2"];
  dispatches = ["evento-1"];
  await open();
  fireEvent.change(cards()[0] as HTMLElement, { target: { value: "2" } });
  await screen.findByText("POST https://receptor/2");
}

test("a card keeps the integration picked on it when the list is read again, and shows the new dispatches", async () => {
  await withSecondIntegrationPicked();
  dispatches = ["evento-1", "evento-2"];
  onWrite = (id, body) => ({ body: { proactiveMessage: message(id, body) } });
  fireEvent.click(button("Edit", 1));
  fireEvent.click(button("Save"));
  await waitFor(() => expect(screen.getAllByText("evento-2")).toHaveLength(2));
  await fetches.settled();
  expect((cards()[0] as HTMLSelectElement).value).toBe("2");
  expect(screen.getByText("POST https://receptor/2")).toBeTruthy();
});

test("another message deleted leaves the integration picked on a card, and its own card is gone before the list is read again", async () => {
  await withSecondIntegrationPicked();
  hold = true;
  fireEvent.click(button("Delete", 1));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(lists).toHaveLength(1));
  await waitFor(() => expect(screen.queryByText("Aviso 8")).toBeNull());
  expect(screen.queryByText("Loading…")).toBeNull();
  await release(0, listed(message("7")));
  await fetches.settled();
  expect((cards()[0] as HTMLSelectElement).value).toBe("2");
});

test("a card reads its address again with the list", async () => {
  await withSecondIntegrationPicked();
  addressToken = "/novo";
  onWrite = (id, body) => ({ body: { proactiveMessage: message(id, body) } });
  fireEvent.click(button("Edit", 1));
  fireEvent.click(button("Save"));
  await screen.findByText("POST https://receptor/2/novo");
});

test("the teams of the inbox left are not offered while those of the next one are read", async () => {
  const { result, rerender } = renderHook(
    ({ inboxId }) => useChatwootTargets("1", true, inboxId),
    { initialProps: { inboxId: "3" } },
  );
  await waitFor(() =>
    expect(result.current?.teams[0]?.name).toBe("Time do inbox 3"),
  );
  rerender({ inboxId: "4" });
  expect(result.current).toBeNull();
  await waitFor(() =>
    expect(result.current?.teams[0]?.name).toBe("Time do inbox 4"),
  );
});

test("what a card shows stays when reading it again fails", async () => {
  await withSecondIntegrationPicked();
  dispatchesStatus = 500;
  addressStatus = 500;
  integrationsStatus = 500;
  onWrite = (id, body) => ({ body: { proactiveMessage: message(id, body) } });
  fireEvent.click(button("Edit", 1));
  fireEvent.click(button("Save"));
  await screen.findByText("Proactive message saved.");
  await fetches.settled();
  expect(screen.getAllByText("evento-1")).toHaveLength(2);
  expect((cards()[0] as HTMLSelectElement).value).toBe("2");
  expect(screen.getByText("POST https://receptor/2")).toBeTruthy();
});

test("a card whose integration is gone falls to the first one", async () => {
  await withSecondIntegrationPicked();
  integrations = ["1", "3"];
  onWrite = (id, body) => ({ body: { proactiveMessage: message(id, body) } });
  fireEvent.click(button("Edit", 1));
  fireEvent.click(button("Save"));
  await waitFor(() =>
    expect((cards()[0] as HTMLSelectElement).value).toBe("1"),
  );
  await waitFor(() =>
    expect(screen.getAllByText("POST https://receptor/1")).toHaveLength(2),
  );
});
