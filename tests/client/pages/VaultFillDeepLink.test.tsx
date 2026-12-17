/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { ToastProvider } from "@/client/components";
import * as ThemeModule from "@/client/contexts/ThemeContext";
import { withI18n } from "@/tests/utils/i18n";
import { stubExports } from "@/tests/utils/module-stub";

// `credential_create` answers with a `fillAt` link so the operator can put the secret in out of
// band. These drive the vault panel through the same `?fill` a real link carries. The assertion
// that matters is the URL: a miss in the selected tenant must leave the parameter alone, so the
// operator can switch tenant in the header (a full reload) and have the same link resolve.
//
// Every assertion reduces to a boolean or a string BEFORE expect: a failing expectation that holds
// a DOM node serializes a cyclic happy-dom tree and stalls the runner.

let entriesPayload: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

let vaultFails = false;

function installFetchStub() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/vault/references")) return json({ references: [] });
    if (url.includes("/vault")) {
      if (vaultFails) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      }
      return json({ entries: entriesPayload });
    }
    return realFetch(input as RequestInfo | URL, init);
  }) as typeof fetch;
}

stubExports(ThemeModule, {
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  useThemedAsset: (path: string) => ({ src: path }),
});

const { VaultPanel } = await import("@/client/pages/resources/VaultPanel");
const { VAULT_CHANGED_EVENT } = await import("@/client/lib/vaultCache");

// Reports the live URL so the assertion is about what the address bar holds, not about internals.
let seenSearch = "";
function SearchProbe() {
  seenSearch = useLocation().search;
  return null;
}

function renderPanel(search: string) {
  return render(
    withI18n(
      <MemoryRouter initialEntries={[`/resources/vault${search}`]}>
        <ToastProvider>
          <SearchProbe />
          <Routes>
            <Route path="/resources/vault" element={<VaultPanel />} />
          </Routes>
        </ToastProvider>
      </MemoryRouter>,
    ),
  );
}

describe("vault fill deeplink", () => {
  beforeEach(() => {
    seenSearch = "";
    vaultFails = false;
    installFetchStub();
  });
  afterEach(cleanup);
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("an id this tenant does not have keeps the parameter and says so", async () => {
    entriesPayload = [
      { id: "9", name: "OpenAI", kind: "openai", isSet: true, references: 0 },
    ];
    renderPanel("?fill=5");
    // The message is the half the operator can act on: the link is not lost, it is in another tenant.
    await waitFor(() => {
      expect(
        screen.queryAllByText(/not in the tenant you have open/i).length,
      ).toBeGreaterThan(0);
    });
    expect(seenSearch).toBe("?fill=5");
  });

  // A failed load leaves the list empty, which looks exactly like "the tenant does not have it" and
  // is a different claim: nothing authoritative was read. Saying it anyway would send the operator
  // switching tenants over what is really a 500, past the panel's own error state and its retry.
  test("a failed load reports nothing about tenants, and keeps the parameter", async () => {
    vaultFails = true;
    entriesPayload = [];
    renderPanel("?fill=5");
    await waitFor(() => {
      expect(seenSearch).toBe("?fill=5");
    });
    // Give the effect every chance to fire before concluding it did not.
    await new Promise((r) => setTimeout(r, 40));
    expect(
      document.body.textContent?.includes("not in the tenant you have open"),
    ).toBe(false);
    expect(seenSearch).toBe("?fill=5");
  });

  test("an id this tenant does have opens the modal and spends the parameter", async () => {
    entriesPayload = [
      { id: "5", name: "OpenAI", kind: "openai", isSet: false, references: 0 },
    ];
    renderPanel("?fill=5");
    await waitFor(() => {
      expect(seenSearch).toBe("");
    });
    // Spending it is only correct because it was used: the fill modal is open on that entry.
    const dialog = screen.queryByRole("dialog", {
      name: "Fill pending credential",
    });
    expect(dialog !== null).toBe(true);
    const values = Array.from(dialog?.querySelectorAll("input") ?? []).map(
      (el) => el.value,
    );
    expect(values).toContain("OpenAI");
  });

  test("an entry the current key cannot read opens to be entered again, and asks for the value", async () => {
    entriesPayload = [
      {
        id: "5",
        name: "OpenAI",
        kind: "openai",
        isSet: true,
        readable: false,
        references: 1,
      },
    ];
    renderPanel("?fill=5");
    await waitFor(() => {
      expect(seenSearch).toBe("");
    });
    const dialog = screen.queryByRole("dialog", {
      name: "Enter the credential again",
    });
    const text = dialog?.textContent ?? "";
    expect({
      open: dialog !== null,
      asks: text.includes("Type the value to save it."),
      keeps: text.includes("Leave blank to keep the current value."),
    }).toEqual({ open: true, asks: true, keeps: false });
  });

  test("a change to the vault made elsewhere reloads the listing", async () => {
    entriesPayload = [
      { id: "5", name: "OpenAI", kind: "openai", isSet: true, references: 0 },
    ];
    renderPanel("");
    await waitFor(() => {
      expect(screen.queryAllByText("OpenAI").length).toBeGreaterThan(0);
    });
    entriesPayload = [
      { id: "5", name: "OpenAI", kind: "openai", isSet: true, references: 0 },
      {
        id: "6",
        name: "CRM",
        kind: "bearer_token",
        isSet: true,
        references: 0,
      },
    ];
    window.dispatchEvent(new Event(VAULT_CHANGED_EVENT));
    await waitFor(() => {
      expect(screen.queryAllByText("CRM").length).toBeGreaterThan(0);
    });
  });
});
