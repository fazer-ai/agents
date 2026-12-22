/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

// The approval block of a Google credential: it asks and shows, and only a click answers.
// `globalThis.fetch` is swapped rather than `mock.module`, whose restore is global to the process.
// Assertions reduce to strings BEFORE expect: a failing expectation holding a DOM node stalls.

const { GoogleApproval } = await import("@/client/components/GoogleApproval");
const { ToastProvider } = await import("@/client/components/Toast");

const realFetch = globalThis.fetch;
afterEach(() => {
  broken = false;
  failedLoads = 0;
  cleanup();
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const QUESTION = {
  status: "question",
  title: "Allow fazer.ai agents to use create_event?",
  message: "**test event**",
  account: "a@example.com",
  envelope: "env-approve",
  expiresAt: "2027-01-01T00:00:00Z",
};
const CHANGE = {
  ...QUESTION,
  title: "Allow fazer.ai agents to use update_event for this event?",
  envelope: "env-change",
};
const REMOVAL = {
  ...QUESTION,
  title: "Allow fazer.ai agents to use delete_event?",
  envelope: "env-remove",
};

let broken = false;
let failedLoads = 0;
function serve(
  over: {
    tool?: object;
    events?: object[];
    request?: object;
    answer?: object;
    change?: object;
    changeTool?: object;
  } = {},
) {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/google/calendars"))
      return json({
        calendars: [
          { id: "a", summary: "A", primary: false, accessRole: "owner" },
          { id: "b", summary: "B", primary: true, accessRole: "owner" },
        ],
      });
    const path = url.split("/approval")[1] ?? "";
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      if (broken) {
        failedLoads++;
        return new Response("{}", { status: 500 });
      }
      return json({
        account: "a@example.com",
        connection: "conn-a",
        tools: [
          {
            tool: "create_event",
            state: "none",
            approvedAt: null,
            expiresAt: null,
            refusedAt: null,
            ...over.tool,
          },
          {
            tool: "update_event",
            state: "none",
            approvedAt: null,
            expiresAt: null,
            refusedAt: null,
            ...(over.changeTool ?? over.tool),
          },
        ],
        events: over.events ?? [],
      });
    }
    posts.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
    if (path === "/request") return json({ result: over.request ?? QUESTION });
    if (path === "/answer")
      return json({
        result: over.answer ?? { status: "approved", eventId: "9" },
      });
    if (path.endsWith("/changes"))
      return json({ result: over.change ?? CHANGE });
    if (path.endsWith("/removal")) return json({ result: REMOVAL });
    if (path.endsWith("/removal/answer"))
      return json({ result: { status: "removed" } });
    return json({ ok: true });
  }) as unknown as typeof fetch;
  return posts;
}

const text = () => document.body.textContent ?? "";
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const mount = (personalAccount = false) =>
  render(
    <ToastProvider>
      <GoogleApproval entryId="5" personalAccount={personalAccount} />
    </ToastProvider>,
  );
const openQuestion = async () => {
  mount();
  fireEvent.click(await button("Approve bookings"));
  fireEvent.click(await button("Open Google's request"));
};

test("the question waits for a click, offers two answers and tells the real reach", async () => {
  const posts = serve();
  await openQuestion();
  await button("Always allow");
  expect(posts.map((p) => p.path)).toEqual(["/request"]);
  // The primary calendar is the one suggested.
  expect(posts[0]?.body.calendarId).toBe("b");
  expect(posts[0]?.body.connection).toBe("conn-a");
  expect(text()).toContain("Allow fazer.ai agents to use create_event?");
  expect(text()).toContain("any calendar of a@example.com");
  expect(text()).toContain("90 days");
  const names = screen
    .getAllByRole("button")
    .map((b) => b.textContent ?? "")
    .filter((n) => /allow/i.test(n));
  expect(names).toEqual(["Don't allow", "Always allow"]);
});

test("allowing asks about moving and cancelling, then about deleting, and each one waits", async () => {
  const posts = serve();
  await openQuestion();
  fireEvent.click(await button("Always allow"));
  await waitFor(() => expect(text()).toContain("Second request"));
  expect(posts.slice(1)).toEqual([
    { path: "/answer", body: { envelope: "env-approve", choice: "always" } },
    { path: "/events/9/changes", body: { language: "en" } },
  ]);
  expect(text()).toContain("move, cancel and change events on any calendar");
  fireEvent.click(await button("Always allow"));
  await button("Delete");
  expect(posts.slice(3)).toEqual([
    { path: "/answer", body: { envelope: "env-change", choice: "always" } },
    { path: "/events/9/removal", body: { language: "en" } },
  ]);
  fireEvent.click(await button("Delete"));
  await waitFor(() =>
    expect(posts.at(-1)).toEqual({
      path: "/events/9/removal/answer",
      body: { envelope: "env-remove" },
    }),
  );
});

test("not allowing sends only that", async () => {
  const posts = serve({ answer: { status: "denied" } });
  await openQuestion();
  fireEvent.click(await button("Don't allow"));
  await button("Approve bookings");
  expect(posts.at(-1)?.body).toEqual({
    envelope: "env-approve",
    choice: "deny",
  });
});

test("without a permanent choice from Google there is no button to allow", async () => {
  serve({ request: { status: "failed", reason: "no_always" } });
  await openQuestion();
  await waitFor(() =>
    expect(text()).toContain("did not offer a permanent permission"),
  );
  expect(screen.queryByRole("button", { name: "Always allow" }) === null).toBe(
    true,
  );
});

test("a left event of another account can only be dismissed", async () => {
  const posts = serve({
    events: [
      {
        id: "3",
        title: "[CANCELLED] test (ABCDE)",
        account: "old@example.com",
        reachable: false,
        created: true,
        startsAt: "2027-01-01T00:00:00Z",
      },
    ],
  });
  mount();
  const del = (await button("Delete test event")) as HTMLButtonElement;
  expect(del.disabled).toBe(true);
  expect(text()).toContain("old@example.com");
  fireEvent.click(await button("I already deleted it in Google"));
  await waitFor(() =>
    expect(posts.map((p) => p.path)).toEqual(["/events/3/dismiss"]),
  );
});

test("near the end it explains how to renew and links Google's permissions", async () => {
  serve({
    tool: {
      state: "expiring",
      approvedAt: "2027-01-01T12:00:00Z",
      expiresAt: "2027-04-01T12:00:00Z",
    },
  });
  mount();
  const link = await screen.findByRole("link", {
    name: /Open Google's permissions/,
  });
  expect(link.getAttribute("href")).toBe(
    "https://studio.workspace.google.com/settings",
  );
  expect(text()).toContain("4/1/2027");
});

test("a refresh that fails keeps the open question, and a first load that fails can be retried", async () => {
  serve();
  mount();
  fireEvent.click(await button("Approve bookings"));
  await button("Open Google's request");
  broken = true;
  fireEvent.click(await button("Open Google's request"));
  await button("Always allow");
  await waitFor(() => expect(failedLoads).toBeGreaterThan(0));
  expect(text()).toContain("Always allow");
  await waitFor(() => expect(text()).toContain("the last refresh failed"));
  broken = false;
  fireEvent.click(await button("Retry"));
  await waitFor(() =>
    expect(text().includes("the last refresh failed")).toBe(false),
  );
  broken = true;
  cleanup();
  mount();
  const retry = await button("Retry");
  broken = false;
  fireEvent.click(retry);
  await button("Approve bookings");
});

const ON_RECORD = {
  approvedAt: "2027-01-01T12:00:00Z",
  expiresAt: "2027-04-01T12:00:00Z",
};
const names = () =>
  screen.getAllByRole("button").map((b) => b.textContent ?? "");

test.each(["approved", "unconfirmed"])(
  "while the permission stands (%s) only a person who removed it is sent to approve again",
  async (state) => {
    const posts = serve({ tool: { state, ...ON_RECORD } });
    mount();
    const again = await button(/^I removed the permission in Google/);
    expect(names()).toEqual([again.textContent ?? ""]);
    fireEvent.click(again);
    fireEvent.click(await button("Open Google's request"));
    await button("Always allow");
    expect(posts.map((p) => p.path)).toEqual(["/request"]);
  },
);

test.each(["expiring", "expired", "refused"])(
  "a permission %s offers to approve again",
  async (state) => {
    serve({ tool: { state, ...ON_RECORD, refusedAt: "2027-02-01T12:00:00Z" } });
    mount();
    await button("Approve again");
    expect(names()).toEqual(["Approve again"]);
  },
);

test("denying the second request says so and still asks to delete the event", async () => {
  const posts = serve({
    request: { status: "not_asked", eventId: "9" },
    answer: { status: "denied", eventId: "9" },
  });
  await openQuestion();
  fireEvent.click(await button("Don't allow"));
  await button("Delete");
  expect(text()).toContain("Moving and cancelling was not approved");
  expect(text().includes("Google did not ask for approval")).toBe(false);
  expect(posts.map((p) => p.path)).toEqual([
    "/request",
    "/events/9/changes",
    "/answer",
    "/events/9/removal",
  ]);
});

test("when Google asks neither, it says so and goes on to delete", async () => {
  serve({
    request: { status: "not_asked", eventId: "9" },
    change: { status: "not_asked" },
  });
  await openQuestion();
  await button("Delete");
  expect(text()).toContain("Google did not ask for approval");
});

test("with booking approved alone the button is about what is missing", async () => {
  serve({
    tool: { state: "approved", ...ON_RECORD },
    changeTool: { state: "none" },
  });
  mount();
  await button("Approve what is missing");
  expect(text()).toContain("Moving and cancelling");
});

test("two permissions in the same state are told once", async () => {
  serve();
  mount();
  await button("Approve bookings");
  expect(text()).toContain("Booking · Moving and cancelling");
  expect(text().split("No approval on record").length).toBe(2);
});

test("a booking approved here is not followed by word that Google asked nothing", async () => {
  serve({ change: { status: "not_asked" } });
  await openQuestion();
  fireEvent.click(await button("Always allow"));
  await button("Delete");
  expect(text().includes("Google did not ask for approval")).toBe(false);
});

const HELD = { state: "held", refusedAt: "2027-01-10T12:00:00Z" };

test.each([true, false])(
  "a refusal with nothing approved is told by date, and what approving does by personal account: %s",
  async (personal) => {
    serve({ tool: HELD, changeTool: { state: "none" } });
    mount(personal);
    await button("Approve bookings");
    expect(text()).toContain("Google refused the agent on 1/10/2027.");
    expect(text().includes("Approve to let it through.")).toBe(personal);
    expect(text().includes("the administrator's policy also decides")).toBe(
      !personal,
    );
    expect(screen.queryByRole("button", { name: /I removed the/ })).toBeNull();
  },
);

test("moving refused and booking approved asks for what is missing", async () => {
  serve({ tool: { state: "approved", ...ON_RECORD }, changeTool: HELD });
  mount();
  await button("Approve what is missing");
  expect(screen.queryByRole("button", { name: /I removed the/ })).toBeNull();
});
