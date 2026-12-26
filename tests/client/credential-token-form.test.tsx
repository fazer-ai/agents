/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentProps } from "react";

// The form of a credential that obtains its own token: what it sends, what it refuses to test and
// what it says when the token endpoint refuses. Assertions reduce to strings and booleans before
// `expect`, which cannot serialize a DOM node here.

const { CredentialForm } = await import("@/client/components/CredentialForm");
const { ToastProvider } = await import("@/client/components/Toast");

const realFetch = globalThis.fetch;
afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

function serve(testAnswer: unknown, testStatus = 200) {
  const sent: { url: string; method: string; body: Record<string, unknown> }[] =
    [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
    });
    const answer = url.includes("/test")
      ? testAnswer
      : { id: "1", ref: "vault:1", entries: [] };
    return new Response(JSON.stringify(answer), {
      status: url.includes("/test") ? testStatus : 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return sent;
}

const OAUTH = {
  tokenUrl: "https://auth.example.com/token",
  scope: null,
  params: {},
  clientAuth: "body" as const,
  tokenPrefix: null,
};

function open(props: Partial<ComponentProps<typeof CredentialForm>> = {}) {
  return render(
    <ToastProvider>
      <CredentialForm
        mode="update"
        initialId="1"
        initialName="shop"
        initialKind="oauth_client_credentials"
        initialOauth={OAUTH}
        onSaved={() => {}}
        onCancel={() => {}}
        {...props}
      />
    </ToastProvider>,
  );
}

const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const testButton = () =>
  screen.getByRole("button", {
    name: /test connection/i,
  }) as HTMLButtonElement;
const click = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("the form of a credential that obtains its own token", () => {
  test("filling a pending entry shows its settings and sends only the client", async () => {
    const sent = serve({ testable: true, ok: true });
    open({ requireValue: true });
    const url = screen.getByLabelText(/token url/i) as HTMLInputElement;
    expect(url.value).toBe(OAUTH.tokenUrl);
    expect(testButton().disabled).toBe(true);
    type(/client id/i, "client-1");
    type(/client secret/i, "secret-1");
    click(/^save$/i);
    await waitFor(() => {
      if (!sent.some((s) => s.method === "PUT")) throw new Error("no write");
    });
    const probe = sent.find((s) => s.url.includes("/test"));
    expect(probe?.body.oauth).toEqual(OAUTH);
    const put = sent.find((s) => s.method === "PUT");
    expect(put?.body.value).toEqual({
      clientId: "client-1",
      clientSecret: "secret-1",
    });
    expect("oauth" in (put?.body ?? {})).toBe(false);
  });

  test("a refusal of the token endpoint is named with its code and status", async () => {
    serve({
      testable: true,
      ok: false,
      code: "token_rejected",
      status: 401,
      oauthError: "invalid_client",
    });
    const { container } = open();
    fireEvent.click(testButton());
    await waitFor(() => {
      if (!/invalid_client/.test(container.textContent ?? ""))
        throw new Error("no message");
    });
    expect(/HTTP 401/.test(container.textContent ?? "")).toBe(true);
  });

  test("changed settings are sent whole, and are not tested against the stored ones", async () => {
    const sent = serve({ testable: true, ok: true });
    open();
    expect(testButton().disabled).toBe(false);
    type(/scope/i, "read");
    expect(testButton().disabled).toBe(true);
    click(/more options/i);
    type(/token header/i, "X-Access-Token");
    // The prefix follows the header until somebody types one.
    const prefix = screen.getByLabelText(
      /text before the token/i,
    ) as HTMLInputElement;
    expect(prefix.value).toBe("");
    click(/^save$/i);
    await waitFor(() => {
      if (!sent.some((s) => s.method === "PUT")) throw new Error("no write");
    });
    const put = sent.find((s) => s.method === "PUT");
    expect(put?.body.oauth).toEqual({ ...OAUTH, scope: "read" });
    expect(put?.body.paramName).toBe("X-Access-Token");
    expect(put?.body.value).toBeUndefined();
  });

  test("a value the server refuses to test is said in its own words, with no way around it", async () => {
    const refusal = "The token URL must be a valid https URL";
    serve({ error: refusal, field: "oauth.tokenUrl" }, 400);
    const { container } = open();
    fireEvent.click(testButton());
    await waitFor(() => {
      if (!container.textContent?.includes(refusal))
        throw new Error("no message");
    });
    expect(/save anyway/i.test(container.textContent ?? "")).toBe(false);
  });

  test("the state says when the token was obtained and until when it holds", () => {
    serve({});
    const { container } = open({
      initialToken: {
        state: "valid",
        obtainedAt: "2098-01-02T10:00:00.000Z",
        expiresAt: "2099-03-04T10:00:00.000Z",
        lastError: null,
      },
    });
    const line = container.querySelector('[data-testid="token-state"]');
    expect(
      /valid until.*2099.*obtained on.*2098/i.test(line?.textContent ?? ""),
    ).toBe(true);
  });

  test("the state says why there is no token", () => {
    serve({});
    const { container } = open({
      initialToken: {
        state: "failed",
        obtainedAt: null,
        expiresAt: null,
        lastError: {
          code: "token_rejected",
          status: 400,
          oauthError: "shop_not_permitted",
          at: "2026-12-25T10:00:00.000Z",
        },
      },
    });
    const line = container.querySelector('[data-testid="token-state"]');
    expect(/shop_not_permitted/.test(line?.textContent ?? "")).toBe(true);
  });
});
