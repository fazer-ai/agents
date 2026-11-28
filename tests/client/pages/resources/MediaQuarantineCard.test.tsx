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
  if (method === "GET" && url.pathname === "/api/v1/media-quarantines")
    return json({
      instance: {},
      quarantines: [
        row("1", "Contato A", 51, "provider_refusal"),
        row("2", "Contato B", 52, "model_sentinel"),
      ],
    });
  if (
    method === "POST" &&
    url.pathname === "/api/v1/media-quarantines/1/release"
  )
    return json({
      instance: {},
      quarantine: {
        ...row("1", "Contato A", 51, "provider_refusal"),
        releasedAt: "2026-11-28T13:00:00.000Z",
      },
    });
  return json({}, 404);
}) as typeof fetch;

afterEach(() => {
  cleanup();
  calls.length = 0;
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
    expect(rows[1]?.textContent).toContain("Model flagged the file");
    expect(screen.queryByRole("switch")).toBeNull();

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
});
