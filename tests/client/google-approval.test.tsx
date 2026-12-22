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
  cutAt = null;
  failedLoads = 0;
  loads = 0;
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
const EVENT = {
  title: "[CANCELLED] Permission test (ABCDE)",
  link: "https://www.google.com/calendar/event?eid=e9",
  account: "a@example.com",
  handle: "ev-9",
};

let broken = false;
let cutAt: { path: string; how: () => Response | Promise<never> } | null = null;
let failedLoads = 0;
let loads = 0;
function serve(
  over: {
    tool?: object;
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
      loads++;
      if (broken) {
        failedLoads++;
        return new Response("{}", { status: 500 });
      }
      return json({
        account: "a@example.com",
        connection: "conn-a",
        eventTitle: "[CANCELLED] next (KLMNP)",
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
      });
    }
    posts.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
    if (cutAt?.path === path) {
      const { how } = cutAt;
      cutAt = null;
      return how();
    }
    if (path === "/request") return json({ result: over.request ?? QUESTION });
    if (path === "/answer")
      return json({
        result: over.answer ?? { status: "approved", event: EVENT },
      });
    if (path === "/changes") return json({ result: over.change ?? CHANGE });
    return json({ ok: true });
  }) as unknown as typeof fetch;
  return posts;
}

const text = () => document.body.textContent ?? "";
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const mount = (personalAccount = false) =>
  render(
    <ToastProvider>
      <GoogleApproval
        entryId="5"
        personalAccount={personalAccount}
        tested={0}
      />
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

const eventLink = () =>
  screen.findByRole("link", { name: /Open the test event/ });

test("allowing asks about moving and cancelling, each waits, and the end tells where the event is", async () => {
  const posts = serve();
  await openQuestion();
  fireEvent.click(await button("Always allow"));
  await waitFor(() => expect(text()).toContain("Second request"));
  expect(posts.slice(1)).toEqual([
    { path: "/answer", body: { envelope: "env-approve", choice: "always" } },
    { path: "/changes", body: { event: "ev-9", language: "en" } },
  ]);
  expect(text()).toContain("move, cancel and change events on any calendar");
  expect(text().includes(EVENT.title)).toBe(false);
  fireEvent.click(await button("Always allow"));
  expect((await eventLink()).getAttribute("href")).toBe(EVENT.link);
  expect(text()).toContain(`“${EVENT.title}” stayed in the calendar`);
  expect(text()).toContain("signed in to Google as a@example.com");
  expect(text().split(EVENT.title).length).toBe(2);
  expect(posts.slice(3)).toEqual([
    { path: "/answer", body: { envelope: "env-change", choice: "always" } },
  ]);
  expect(names().some((n) => /delete/i.test(n))).toBe(false);
});

test.each(["request", "answer"])(
  "when Google does not answer the %s, the title is there to look for",
  async (when) => {
    const posts = serve({
      [when]: {
        status: "failed",
        reason: "unknown",
        event: { ...EVENT, link: null, handle: null },
      },
    });
    await openQuestion();
    if (when === "answer") fireEvent.click(await button("Always allow"));
    await waitFor(() =>
      expect(text()).toContain("we do not know whether it went through"),
    );
    expect(text()).toContain(`“${EVENT.title}” may have been created`);
    expect(text()).toContain("signed in to Google as a@example.com");
    expect(screen.queryByRole("link", { name: /test event/ })).toBeNull();
    await button("Approve bookings");
    expect(posts.some((p) => p.path === "/changes")).toBe(false);
  },
);

test.each([
  ["changed", "The test event was changed"],
  ["unproven", "We could not check the test event"],
])(
  "a second request stopped because the event is %s says why",
  async (reason, why) => {
    serve({ change: { status: "failed", reason } });
    await openQuestion();
    fireEvent.click(await button("Always allow"));
    await waitFor(() => expect(text()).toContain(why));
    expect(text()).toContain("moving and cancelling was not approved");
    await eventLink();
  },
);

for (const when of ["asking", "answering"])
  test(`an event Google does not find is not said to be in the calendar: ${when}`, async () => {
    const gone = { status: "failed", reason: "gone" };
    const posts = serve({
      request: { status: "not_asked", event: EVENT },
      ...(when === "asking" ? { change: gone } : { answer: gone }),
    });
    await openQuestion();
    if (when === "answering") fireEvent.click(await button("Always allow"));
    await waitFor(() =>
      expect(text()).toContain("Google did not find the test event"),
    );
    expect(posts.at(-1)?.path).toBe(when === "asking" ? "/changes" : "/answer");
    expect(text().includes(EVENT.title)).toBe(false);
    expect(screen.queryByRole("link", { name: /test event/ })).toBeNull();
  });

test("an event Google does not find leaves the earlier ones on screen", async () => {
  const over: Parameters<typeof serve>[0] = {
    request: { status: "not_asked", event: EVENT },
    change: { status: "failed", reason: "changed" },
  };
  serve(over);
  await openQuestion();
  await eventLink();
  over.request = {
    status: "not_asked",
    event: { ...EVENT, title: "second one", handle: "ev-10" },
  };
  over.change = { status: "failed", reason: "gone" };
  fireEvent.click(await button("Approve bookings"));
  fireEvent.click(await button("Open Google's request"));
  await waitFor(() =>
    expect(text()).toContain("Google did not find the test event"),
  );
  expect(text()).toContain(EVENT.title);
  expect(text().includes("second one")).toBe(false);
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

test.each(["approved", "unconfirmed", "expiring"])(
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

test.each(["expired", "refused"])(
  "a permission %s offers to approve again",
  async (state) => {
    serve({ tool: { state, ...ON_RECORD, refusedAt: "2027-02-01T12:00:00Z" } });
    mount();
    await button("Approve again");
    expect(names()).toEqual(["Approve again"]);
  },
);

test("denying the second request says so and still tells where the event is", async () => {
  const posts = serve({
    request: { status: "not_asked", event: EVENT },
    answer: { status: "denied" },
  });
  await openQuestion();
  fireEvent.click(await button("Don't allow"));
  await eventLink();
  expect(text()).toContain("Moving and cancelling was not approved");
  expect(posts.map((p) => p.path)).toEqual(["/request", "/changes", "/answer"]);
});

test("when Google asks neither, it says so for this calendar and claims no permission", async () => {
  serve({
    request: { status: "not_asked", event: EVENT },
    change: { status: "not_asked" },
  });
  await openQuestion();
  await eventLink();
  expect(text()).toContain(
    "Google did not ask for approval on this calendar (Booking · Moving and cancelling), so no approval was recorded.",
  );
  expect(text()).toContain("If Google already has a permission saved");
  await screen.findByRole("link", { name: /Open Google's permissions/ });
  expect(text()).toContain("No approval on record");
});

test("with booking on record, not asking about it goes without saying", async () => {
  serve({
    tool: { state: "approved", ...ON_RECORD },
    changeTool: { state: "none" },
    request: { status: "not_asked", event: EVENT },
    change: { status: "not_asked" },
  });
  mount();
  fireEvent.click(await button("Approve what is missing"));
  fireEvent.click(await button("Open Google's request"));
  await eventLink();
  expect(text()).toContain("on this calendar (Moving and cancelling), so");
});

test("two attempts leave two events, both told", async () => {
  serve({
    request: { status: "not_asked", event: { ...EVENT, handle: null } },
  });
  await openQuestion();
  await eventLink();
  serve({
    request: {
      status: "not_asked",
      event: { ...EVENT, title: "second (FGHJK)", handle: null },
    },
  });
  fireEvent.click(await button("Approve bookings"));
  fireEvent.click(await button("Open Google's request"));
  await waitFor(() => expect(text()).toContain("second (FGHJK)"));
  expect(text()).toContain(EVENT.title);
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

test("booking approved and nothing asked about moving is told only for moving", async () => {
  serve({ change: { status: "not_asked" } });
  await openQuestion();
  fireEvent.click(await button("Always allow"));
  await eventLink();
  expect(text()).toContain("on this calendar (Moving and cancelling), so");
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

test("an approval not confirmed yet says what settles it and offers nothing to approve", async () => {
  serve({ tool: { state: "unconfirmed", ...ON_RECORD } });
  mount();
  await screen.findByText(/Google refused the agent right after the click/);
  expect(text().includes("Test writing")).toBe(false);
  expect(names().some((n) => /^Approve/.test(n))).toBe(false);
});

test("a permission accepted past its estimated date says so, with nothing to approve", async () => {
  serve({ tool: { state: "outlasted", ...ON_RECORD } });
  mount();
  await screen.findByText(/Google still accepts/);
  expect(text().includes("probably expired")).toBe(false);
  expect(names().some((n) => /^Approve/.test(n))).toBe(false);
});

test("moving already approved, not asking about it does not send the person to remove it", async () => {
  serve({
    tool: { state: "refused", ...ON_RECORD, refusedAt: "2027-02-01T12:00:00Z" },
    changeTool: { state: "approved", ...ON_RECORD },
    change: { status: "not_asked" },
  });
  mount();
  fireEvent.click(await button("Approve again"));
  fireEvent.click(await button("Open Google's request"));
  fireEvent.click(await button("Always allow"));
  await eventLink();
  expect(text().includes("Google did not ask")).toBe(false);
  expect(text().includes("remove it there")).toBe(false);
});

test("the title is on screen before the request is sent", async () => {
  const posts = serve();
  mount();
  fireEvent.click(await button("Approve bookings"));
  await button("Open Google's request");
  expect(text()).toContain("[CANCELLED] next (KLMNP)");
  // Another read would change the title under the person's eyes.
  expect(loads).toBe(1);
  expect(posts).toEqual([]);
});

const CUTS: [string, () => Response | Promise<never>][] = [
  ["the connection dropped", () => Promise.reject(new TypeError("dropped"))],
  ["a proxy gave up", () => new Response("<html>", { status: 504 })],
  [
    "the server broke",
    () => Response.json({ error: "Internal error" }, { status: 500 }),
  ],
];
for (const when of ["/request", "/answer"])
  test.each(CUTS)(
    `${when} cut short keeps the title on screen: %s`,
    async (_n, cut) => {
      serve();
      cutAt = { path: when, how: cut };
      await openQuestion();
      if (when === "/answer") fireEvent.click(await button("Always allow"));
      await waitFor(() => expect(text()).toContain("The connection was cut"));
      expect(text()).toContain(
        "“[CANCELLED] next (KLMNP)” may have been created",
      );
      expect(text()).toContain("signed in to Google as a@example.com");
      // A reload takes the title off the screen, and nothing else shows it.
      expect(text()).toContain("Write down the title of the event below");
    },
  );

test("a second request cut short keeps the event and says so", async () => {
  serve();
  cutAt = { path: "/changes", how: () => Promise.reject(new TypeError("x")) };
  await openQuestion();
  fireEvent.click(await button("Always allow"));
  await eventLink();
  expect(text()).toContain("The connection was cut");
  expect(text().includes("may have been created")).toBe(false);
});

test("a refusal of the server that sent nothing, or a cut denial, claims no event", async () => {
  serve();
  const refusal = { error: "Google took too long. Nothing was sent." };
  cutAt = {
    path: "/request",
    how: () => Response.json(refusal, { status: 504 }),
  };
  await openQuestion();
  await waitFor(() => expect(text()).toContain(refusal.error));
  expect(text().includes("may have been created")).toBe(false);
  cutAt = { path: "/answer", how: () => Promise.reject(new TypeError("x")) };
  fireEvent.click(await button("Open Google's request"));
  fireEvent.click(await button("Don't allow"));
  await waitFor(() => expect(text()).toContain("It could not be done"));
  expect(text().includes("may have been created")).toBe(false);
});

test("a connection test run beside it refreshes what it says", async () => {
  serve({
    tool: { state: "refused", ...ON_RECORD, refusedAt: "2027-02-01T12:00:00Z" },
  });
  const at = (tested: number) => (
    <ToastProvider>
      <GoogleApproval entryId="5" personalAccount={false} tested={tested} />
    </ToastProvider>
  );
  const view = render(at(0));
  await button("Approve again");
  serve({ tool: { state: "approved", ...ON_RECORD } });
  view.rerender(at(1));
  await screen.findByText(/Approved on/);
});
