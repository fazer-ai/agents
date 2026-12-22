/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

// The write and invite results of the connection test speak for the calendar they ran on: Google's
// approval policy differs between a private and a shared calendar. Picking another calendar hides
// them until that one is tested, and a refreshed list that no longer holds the selection moves it.

// `globalThis.fetch` is swapped rather than `mock.module`, whose restore is global to the process.
// Assertions reduce to strings BEFORE expect: a failing expectation holding a DOM node stalls.

const { GoogleConnectionTest } = await import(
  "@/client/components/GoogleConnectionTest"
);
const { GOOGLE_DOCS_ANCHORS } = await import("@/client/lib/docs");
const { ToastProvider } = await import("@/client/components/Toast");

const realFetch = globalThis.fetch;

type Report = {
  ok: boolean;
  checks: Array<{ check: string; status: string; step?: string }>;
  calendars: Array<{ id: string; summary: string }>;
};

function serve(reports: Report[]): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/oauth/google/test")) {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return json(reports.shift());
    }
    return json({ days: [] });
  }) as unknown as typeof fetch;
  return bodies;
}

afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

const BOTH = [
  { id: "private", summary: "Particular" },
  { id: "shared", summary: "Recepção" },
];
const listed = (calendars = BOTH): Report => ({
  ok: true,
  checks: [
    { check: "token", status: "ok" },
    { check: "calendar", status: "ok" },
    { check: "write", status: "skipped" },
    { check: "invite", status: "skipped" },
  ],
  calendars,
});
const wrote: Report = {
  ok: true,
  checks: [
    { check: "token", status: "ok" },
    { check: "calendar", status: "ok" },
    { check: "write", status: "ok" },
    { check: "invite", status: "ok" },
  ],
  calendars: BOTH,
};

const text = () => document.body.textContent ?? "";

async function testWriting(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: /test writing/i }));
  await waitFor(() => {
    if (!text().includes("(on Particular)")) throw new Error("not yet");
  });
}

let told = 0;
const onTested = () => {
  told++;
};

test("picking another calendar hides the results of the one that was tested", async () => {
  serve([listed(), wrote]);
  render(
    <ToastProvider>
      <GoogleConnectionTest
        onTested={onTested}
        entryId="1"
        personalAccount={false}
      />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
  await waitFor(() => {
    if (!screen.queryByRole("combobox")) throw new Error("no select");
  });
  const before = told;
  await testWriting();
  await waitFor(() => expect(told).toBe(before + 1));
  const onPrivate = text().includes("Creating and cancelling an event");
  const select = screen.getByRole("combobox");
  fireEvent.change(select, { target: { value: "shared" } });
  const afterSwitch = text();
  expect({
    onPrivate,
    writeShown: afterSwitch.includes("Creating and cancelling an event"),
    inviteShown: afterSwitch.includes("Inviting a guest"),
  }).toEqual({ onPrivate: true, writeShown: false, inviteShown: false });
  fireEvent.change(select, { target: { value: "private" } });
  expect(text().includes("(on Particular)")).toBe(true);
});

test("a refreshed list without the selected calendar moves the selection to one it holds", async () => {
  const bodies = serve([
    listed(),
    listed([{ id: "shared", summary: "Recepção" }]),
    wrote,
  ]);
  render(
    <ToastProvider>
      <GoogleConnectionTest
        onTested={onTested}
        entryId="1"
        personalAccount={false}
      />
    </ToastProvider>,
  );
  const run = screen.getByRole("button", { name: /test connection/i });
  fireEvent.click(run);
  await waitFor(() => {
    if (!screen.queryByRole("combobox")) throw new Error("no select");
  });
  fireEvent.click(run);
  await waitFor(() => {
    if (text().includes("Particular")) throw new Error("old list");
  });
  fireEvent.click(screen.getByRole("button", { name: /test writing/i }));
  await waitFor(() => {
    if (bodies.length < 3) throw new Error("not yet");
  });
  expect(bodies[2]).toEqual({ calendarId: "shared" });
});

test("a failed cleanup on a calendar that left the list stays on screen, under that calendar's name", async () => {
  serve([
    listed(),
    {
      ok: false,
      checks: [
        { check: "token", status: "ok" },
        { check: "calendar", status: "ok" },
        { check: "write", status: "failed", step: "retry" },
        { check: "invite", status: "ok" },
      ],
      calendars: [{ id: "shared", summary: "Recepção" }],
    },
  ]);
  render(
    <ToastProvider>
      <GoogleConnectionTest
        onTested={onTested}
        entryId="1"
        personalAccount={false}
      />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
  await waitFor(() => {
    if (!screen.queryByRole("combobox")) throw new Error("no select");
  });
  fireEvent.click(screen.getByRole("button", { name: /test writing/i }));
  await waitFor(() => {
    if (text().includes("Particular") && !text().includes("(on Particular)"))
      throw new Error("old list");
    if (!text().includes("Recepção")) throw new Error("not yet");
  });
  const after = text();
  expect({
    writeShown: after.includes(
      "Creating and cancelling an event (on Particular)",
    ),
    inviteShown: after.includes("Inviting a guest"),
  }).toEqual({ writeShown: true, inviteShown: false });
});

test.each([true, false])(
  "a held write leads to the section of the account's kind, personal: %s",
  async (personalAccount) => {
    serve([
      {
        ok: false,
        checks: [
          { check: "token", status: "ok" },
          { check: "calendar", status: "ok" },
          { check: "write", status: "failed", step: "write_policy" },
          { check: "invite", status: "skipped" },
        ],
        calendars: BOTH,
      },
    ]);
    render(
      <ToastProvider>
        <GoogleConnectionTest
          onTested={onTested}
          entryId="1"
          personalAccount={personalAccount}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
    const link = await screen.findByRole("link", {
      name: personalAccount ? /Learn more/ : /See how to fix it/,
    });
    const { personalAccount: personal, workspacePolicy } = GOOGLE_DOCS_ANCHORS;
    expect(
      link
        .getAttribute("href")
        ?.endsWith(personalAccount ? personal : workspacePolicy),
    ).toBe(true);
  },
);
