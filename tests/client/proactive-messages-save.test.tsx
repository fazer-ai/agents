/// <reference lib="dom" />

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { ProactiveMessagesTab } from "@/client/pages/agents/ProactiveMessagesTab";
import { fetchTracker } from "@/tests/utils/fetch-settle";
import { withI18n } from "../utils/i18n";

// The proactive message form against another person's save and against what is typed while its own
// save runs: neither may be lost without the operator choosing so.

const fetches = fetchTracker();
const realFetch = globalThis.fetch;
const REV = (n: number) => `2026-12-20T10:00:0${n}.000Z`;
const definition = (over: Record<string, unknown> = {}) => ({
  id: "7",
  agentId: "1",
  key: "aviso",
  name: "Aviso",
  inboxId: "3",
  inboxSupportsTemplates: true,
  inboxContent: "template",
  canSend: true,
  text: null,
  description: "Descrição",
  template: {
    name: "aviso",
    language: "pt_BR",
    category: "UTILITY",
    bodyFields: [],
    headerFields: [],
    buttonFields: [],
  },
  options: [],
  answerWindowHours: 24,
  createdAt: REV(0),
  updatedAt: REV(1),
  ...over,
});
const INBOX = {
  id: "3",
  name: "WhatsApp",
  supportsTemplates: true,
  content: "template",
  textReach: null,
  banRisk: false,
  templates: [
    {
      name: "aviso",
      language: "pt_BR",
      category: "UTILITY",
      parameterFormat: "NAMED",
      header: null,
      body: "Oi",
      buttons: [],
      examples: { header: [], body: [], buttons: [] },
    },
  ],
  templatesError: null,
};

type Call = { method: string; path: string; body: Record<string, unknown> };
let calls: Call[] = [];
// What the server holds, and how it answers a write.
let stored: ReturnType<typeof definition>[] = [];
let onWrite: (c: Call) => Promise<Response>;
// What the read of the messages waits for.
let heldRead: Promise<void> | null = null;
// A list that was read before what `stored` holds now.
let heldList: ReturnType<typeof definition>[] | null = null;
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const writes = () => calls.filter((c) => c.method !== "GET");

beforeEach(() => {
  calls = [];
  stored = [definition()];
  heldRead = null;
  heldList = null;
  onWrite = async (c) =>
    reply({ proactiveMessage: definition({ ...c.body, updatedAt: REV(2) }) });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetches.track(
      (async () => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        const call = {
          method: (init?.method ?? "GET").toUpperCase(),
          path: url.pathname,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        };
        calls.push(call);
        if (call.method !== "GET") return onWrite(call);
        if (call.path.endsWith("/proactive-messages")) {
          const list = heldList ?? stored;
          await heldRead;
          return reply({ proactiveMessages: list });
        }
        if (call.path.endsWith("/proactive-messages/inboxes"))
          return reply({ inboxes: [INBOX] });
        if (call.path.endsWith("/proactive-messages/7")) {
          await heldRead;
          return stored[0]
            ? reply({ proactiveMessage: stored[0] })
            : reply({ error: "gone" }, 404);
        }
        if (call.path.endsWith("/dispatches")) return reply({ dispatches: [] });
        return reply({ instances: [], tools: [], labels: [], teams: [] });
      })(),
    )) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  fetches.reset();
});

const button = (name: string) =>
  screen.getByRole("button", { name }) as HTMLButtonElement;
const nameField = () => screen.getByLabelText(/^Name/) as HTMLInputElement;
const type = (value: string) =>
  fireEvent.change(nameField(), { target: { value } });

async function open(label = "Edit") {
  render(
    withI18n(
      <MemoryRouter>
        <ToastProvider>
          <ProactiveMessagesTab agentId="1" />
        </ToastProvider>
      </MemoryRouter>,
    ),
  );
  fireEvent.click(await screen.findByRole("button", { name: label }));
  await fetches.settled();
}

// Holds a write until released.
function held(answer: (c: Call) => Response) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  onWrite = async (c) => {
    await gate;
    return answer(c);
  };
  return () => release();
}

const refused = () =>
  reply({ error: "changed", field: "expectedUpdatedAt" }, 409);

test("a save names the revision the form was filled from, and closes the form", async () => {
  await open();
  type("Meu nome");
  fireEvent.click(button("Save"));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
  );
  expect(writes()[0]).toMatchObject({
    method: "PATCH",
    body: { name: "Meu nome", expectedUpdatedAt: REV(1) },
  });
});

test("a save over another person's change stays open, says so, and can bring their version", async () => {
  await open();
  type("Meu nome");
  onWrite = async () => refused();
  stored = [definition({ name: "Nome deles", updatedAt: REV(5) })];
  fireEvent.click(button("Save"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "changed by someone else",
  );
  expect(nameField().value).toBe("Meu nome");
  fireEvent.click(button("Reload"));
  await waitFor(() => expect(nameField().value).toBe("Nome deles"));
  expect(screen.queryByRole("alert")).toBeNull();
  type("Nome deles, revisto");
  fireEvent.click(button("Save"));
  await fetches.settled();
  expect(writes().at(-1)?.body).toMatchObject({
    name: "Nome deles, revisto",
    expectedUpdatedAt: REV(5),
  });
});

test("a save over another person's change can be repeated on purpose, and only then names no revision", async () => {
  await open();
  type("Meu nome");
  onWrite = async (c) =>
    "expectedUpdatedAt" in c.body
      ? refused()
      : reply({ proactiveMessage: definition(c.body) });
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  fireEvent.click(button("Save anyway"));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
  );
  expect(writes()).toHaveLength(2);
  expect(writes()[1]?.body).toMatchObject({ name: "Meu nome" });
});

test("a repeat refused for another reason stops offering to overwrite", async () => {
  await open();
  onWrite = async (c) =>
    "expectedUpdatedAt" in c.body
      ? refused()
      : reply({ error: "key taken", field: "key" }, 409);
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  fireEvent.click(button("Save anyway"));
  await screen.findByText("key taken");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("nothing else can be done to the form while their version is on its way", async () => {
  await open();
  onWrite = async () => refused();
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await fetches.settled();
  let release: () => void = () => {};
  heldRead = new Promise((r) => {
    release = r;
  });
  stored = [definition({ name: "Nome deles", updatedAt: REV(5) })];
  fireEvent.click(button("Reload"));
  expect(button("Cancel").disabled).toBe(true);
  expect(button("Edit").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Save anyway" })).toBeNull();
  release();
  await waitFor(() => expect(nameField().value).toBe("Nome deles"));
  await fetches.settled();
  expect(button("Cancel").disabled).toBe(false);
});

test("their version that cannot be read leaves the form and the choice as they were", async () => {
  await open();
  type("Meu nome");
  onWrite = async () => refused();
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await fetches.settled();
  stored = [];
  fireEvent.click(button("Reload"));
  await screen.findByText("gone");
  await fetches.settled();
  expect(nameField().value).toBe("Meu nome");
  expect(button("Save anyway").disabled).toBe(false);
});

test("a form closed after the refusal opens again on their version", async () => {
  await open();
  onWrite = async () => refused();
  stored = [definition({ name: "Nome deles", updatedAt: REV(5) })];
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  await fetches.settled();
  fireEvent.click(button("Cancel"));
  fireEvent.click(button("Edit"));
  expect(nameField().value).toBe("Nome deles");
});

test("what was saved is on the list before the list is read again, and one more save goes over it", async () => {
  await open();
  type("Meu nome");
  heldRead = new Promise(() => {});
  fireEvent.click(button("Save"));
  await screen.findByText("Meu nome");
  await waitFor(() => expect(button("Edit").disabled).toBe(false));
  fireEvent.click(button("Edit"));
  expect(nameField().value).toBe("Meu nome");
});

test("a list read before a later save does not put the older version back", async () => {
  await open();
  type("Primeiro");
  let first: () => void = () => {};
  heldRead = new Promise((r) => {
    first = r;
  });
  heldList = [definition({ name: "Primeiro", updatedAt: REV(2) })];
  fireEvent.click(button("Save"));
  await screen.findByText("Primeiro");
  heldList = null;
  heldRead = null;
  await waitFor(() => expect(button("Edit").disabled).toBe(false));
  fireEvent.click(button("Edit"));
  type("Segundo");
  stored = [definition({ name: "Segundo", updatedAt: REV(3) })];
  fireEvent.click(button("Save"));
  await screen.findByText("Segundo");
  await fetches.settled();
  first();
  await fetches.settled();
  expect(screen.queryByText("Primeiro")).toBeNull();
  expect(screen.getByText("Segundo")).toBeTruthy();
});

test("the first message is on the list as soon as it is saved", async () => {
  stored = [];
  await open("New proactive message");
  fireEvent.change(screen.getByLabelText(/^Key/), { target: { value: "k1" } });
  type("Primeiro");
  for (const s of screen.getAllByRole("combobox") as HTMLSelectElement[]) {
    const option = [...s.options].find((o) => o.value !== "" && !o.disabled);
    if (option) fireEvent.change(s, { target: { value: option.value } });
  }
  heldRead = new Promise(() => {});
  fireEvent.click(button("Save"));
  await screen.findByText("Primeiro");
  expect(screen.queryByText("No proactive messages yet")).toBeNull();
});

test("the cards read their dispatches again after a save", async () => {
  await open();
  const reads = () =>
    calls.filter((c) => c.path.endsWith("/dispatches")).length;
  const before = reads();
  fireEvent.click(button("Save"));
  await fetches.settled();
  expect(reads()).toBe(before + 1);
});

test("another refusal is shown as it came, with nothing to overwrite", async () => {
  await open();
  type("Meu nome");
  onWrite = async () => reply({ error: "key taken", field: "key" }, 409);
  fireEvent.click(button("Save"));
  await screen.findByText("key taken");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(nameField().value).toBe("Meu nome");
});

test("what is typed while the save runs stays in the open form, and the next save goes over the first", async () => {
  await open();
  type("Primeiro");
  const release = held((c) =>
    reply({ proactiveMessage: definition({ ...c.body, updatedAt: REV(2) }) }),
  );
  fireEvent.click(button("Save"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  const field = nameField();
  type("Segundo");
  // The form on screen is the one being saved: no other takes its place meanwhile.
  expect(button("Edit").disabled).toBe(true);
  expect(button("Delete").disabled).toBe(true);
  // The list is read again after the save, and takes its time.
  let list: () => void = () => {};
  heldRead = new Promise((r) => {
    list = r;
  });
  release();
  await screen.findByText(/^Saved as it was when you clicked/);
  await fetches.settled();
  expect(field.isConnected).toBe(true);
  list();
  await fetches.settled();
  // The same field, not a redrawn one: the cursor is still in it.
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("Segundo");
  fireEvent.click(button("Save"));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]?.body).toMatchObject({
    name: "Segundo",
    expectedUpdatedAt: REV(2),
  });
});

test("a new message typed on while it is created goes on as an edit of it", async () => {
  stored = [];
  await open("New proactive message");
  fireEvent.change(screen.getByLabelText(/^Key/), { target: { value: "k1" } });
  type("Primeiro");
  const selects = screen.getAllByRole("combobox") as HTMLSelectElement[];
  for (const s of selects) {
    const option = [...s.options].find((o) => o.value !== "" && !o.disabled);
    if (option) fireEvent.change(s, { target: { value: option.value } });
  }
  const release = held((c) =>
    reply({ proactiveMessage: definition({ ...c.body, updatedAt: REV(3) }) }),
  );
  fireEvent.click(button("Save"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.method).toBe("POST");
  type("Segundo");
  release();
  await screen.findByText(/^Saved as it was when you clicked/);
  fireEvent.click(button("Save"));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]).toMatchObject({
    method: "PATCH",
    path: "/api/v1/proactive-messages/7",
    body: { name: "Segundo", expectedUpdatedAt: REV(3) },
  });
});
