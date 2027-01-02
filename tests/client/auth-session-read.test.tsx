/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

// The page reads the session again on the way back to it (docs/auth.md), through the real provider and
// API client.

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

const realFetch = globalThis.fetch;
const ownHidden = Object.getOwnPropertyDescriptor(document, "hidden");
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  if (ownHidden) Object.defineProperty(document, "hidden", ownHidden);
  else Reflect.deleteProperty(document, "hidden");
});

const seen: unknown[] = [];
let refresh = async () => {};
function Who() {
  const auth = useAuth();
  refresh = auth.refresh;
  if (seen.at(-1) !== auth.user) seen.push(auth.user);
  return <div>who:{auth.user?.id ?? "nobody"}</div>;
}
const comeBack = () =>
  act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });

test("coming back keeps the same account object, a session ended elsewhere signs out, and a hidden page says it is hidden", async () => {
  let signedIn = true;
  const hiddenMarks: (string | null)[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(
      input instanceof Request ? input.headers : init?.headers,
    );
    hiddenMarks.push(headers.get("x-page-hidden"));
    const user = { id: "7", email: "ana@example.com", role: "AGENT" };
    return new Response(
      JSON.stringify({ user: signedIn ? { ...user, tenantId: "1" } : null }),
      { headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  render(
    <ThemeProvider>
      <AuthProvider>
        <Who />
      </AuthProvider>
    </ThemeProvider>,
  );
  await waitFor(() => expect(screen.getByText("who:7")).toBeTruthy());
  // NOTE: the page starts to watch for a return in an effect, which may run after the screen changed.
  await act(async () => {});
  const objects = seen.length;
  await comeBack();
  await waitFor(() => expect(hiddenMarks).toEqual([null, null]));
  await act(async () => {});
  expect(seen).toHaveLength(objects);

  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => true,
  });
  await act(() => refresh());
  expect(hiddenMarks).toEqual([null, null, "1"]);
  Reflect.deleteProperty(document, "hidden");

  signedIn = false;
  await comeBack();
  await waitFor(() => expect(screen.getByText("who:nobody")).toBeTruthy());
});
