/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { MediaQuarantineCard } from "@/client/pages/resources/MediaQuarantineCard";

// The media quarantine card (docs/media-quarantine.md): what it lists, and that releasing goes through
// a confirmation before the POST, after which the row leaves the list. It offers no switch for the
// guard itself.

const realFetch = globalThis.fetch;
let lastPage = true;
// Set to cut the list response's body while it is read.
let listThrows = false;
const calls: Array<{ method: string; path: string }> = [];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const row = (id: string, name: string, conv: number, signal: string) => ({
  id,
  chatwootInstanceId: "1",
  contactId: id,
  chatwootContactId: 700 + Number(id),
  conversationId: `9${id}`,
  chatwootConversationId: conv,
  chatwootInboxId: 4,
  messageId: 1,
  attachmentId: 2,
  signal,
  provider: "openai",
  createdAt: "2026-11-28T12:00:00.000Z",
  releasedAt: null,
  releasedBy: null,
  contactName: name,
});

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : null;
  const url = new URL(String(req ? req.url : input));
  const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
  calls.push({ method, path: url.pathname });
  if (
    listThrows &&
    method === "GET" &&
    url.pathname === "/api/v1/media-quarantines"
  )
    return new Response(
      new ReadableStream({
        start(c) {
          c.error(new TypeError("body stream cut"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  if (method === "GET" && url.pathname === "/api/v1/media-quarantines")
    return url.searchParams.get("before") === "2"
      ? json({
          instance: {},
          quarantines: [row("0", "Contato Z", 50, "provider_safety_block")],
          nextBefore: null,
        })
      : json({
          instance: {},
          quarantines: [
            row("1", "Contato A", 51, "provider_refusal"),
            row("2", "Contato B", 52, "model_sentinel"),
          ],
          nextBefore: lastPage ? null : "2",
        });
  const released = /^\/api\/v1\/media-quarantines\/(\d+)\/release$/.exec(
    url.pathname,
  );
  if (method === "POST" && released)
    return json({
      instance: {},
      quarantine: {
        ...row(released[1] as string, "Contato", 51, "provider_refusal"),
        releasedAt: "2026-11-28T13:00:00.000Z",
      },
    });
  return json({}, 404);
}) as typeof fetch;

afterEach(() => {
  cleanup();
  calls.length = 0;
  lastPage = true;
  listThrows = false;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("the media quarantine card", () => {
  test("lists each contact with its signal and conversation, and releases only after the confirmation", async () => {
    render(
      <MemoryRouter>
        <ToastProvider>
          <MediaQuarantineCard />
        </ToastProvider>
      </MemoryRouter>,
    );
    const rows = await waitFor(() => {
      const r = screen.getAllByTestId("media-quarantine-row");
      expect(r).toHaveLength(2);
      return r;
    });
    expect(rows[0]?.textContent).toContain("Contato A");
    expect(rows[0]?.textContent).toContain("Provider refused the file");
    expect(rows[0]?.textContent).toContain("Conversation #51");
    expect(rows[0]?.textContent).toContain("Quarantine #1");
    expect(rows[1]?.textContent).toContain("Model flagged the file");
    expect(screen.queryByRole("switch")).toBeNull();
    // No way into the conversation from here: its page shows the file.
    expect(rows[0]?.querySelector("a")).toBeNull();
    expect(screen.queryByText("Show older")).toBeNull();

    const releaseA = rows[0]?.querySelector("button") as HTMLButtonElement;
    fireEvent.click(releaseA);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    const dialog = await waitFor(() => screen.getByRole("dialog"));
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Release",
    ) as HTMLButtonElement;
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(screen.getAllByTestId("media-quarantine-row")).toHaveLength(1),
    );
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(
      ["/api/v1/media-quarantines/1/release"],
    );
    expect(screen.getByTestId("media-quarantine-row").textContent).toContain(
      "Contato B",
    );
  });

  test("an older page is one click away, so no episode is out of reach", async () => {
    lastPage = false;
    render(
      <MemoryRouter>
        <ToastProvider>
          <MediaQuarantineCard />
        </ToastProvider>
      </MemoryRouter>,
    );
    const more = await waitFor(() => screen.getByText("Show older"));
    fireEvent.click(more);
    await waitFor(() =>
      expect(screen.getAllByTestId("media-quarantine-row")).toHaveLength(3),
    );
    expect(
      screen.getAllByTestId("media-quarantine-row")[2]?.textContent,
    ).toContain("Contato Z");
    expect(screen.queryByText("Show older")).toBeNull();
  });

  test("releasing the last loaded rows brings the older ones in, instead of an empty list", async () => {
    lastPage = false;
    render(
      <MemoryRouter>
        <ToastProvider>
          <MediaQuarantineCard />
        </ToastProvider>
      </MemoryRouter>,
    );
    for (const id of ["1", "2"]) {
      const rows = await waitFor(() => {
        const r = screen.getAllByTestId("media-quarantine-row");
        expect(r.length).toBeGreaterThan(0);
        return r;
      });
      fireEvent.click(rows[0]?.querySelector("button") as HTMLButtonElement);
      const dialog = await waitFor(() => screen.getByRole("dialog"));
      fireEvent.click(
        Array.from(dialog.querySelectorAll("button")).find(
          (b) => b.textContent === "Release",
        ) as HTMLButtonElement,
      );
      await waitFor(() =>
        expect(
          calls.some(
            (c) =>
              c.method === "POST" &&
              c.path === `/api/v1/media-quarantines/${id}/release`,
          ),
        ).toBe(true),
      );
    }
    await waitFor(() =>
      expect(screen.getByTestId("media-quarantine-row").textContent).toContain(
        "Contato Z",
      ),
    );
    expect(screen.queryByText("No contact is in quarantine.")).toBeNull();
  });
  test("a list request that throws shows the retry, not an endless skeleton", async () => {
    listThrows = true;
    render(
      <MemoryRouter>
        <ToastProvider>
          <MediaQuarantineCard />
        </ToastProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Retry")).toBeTruthy());
  });
});
