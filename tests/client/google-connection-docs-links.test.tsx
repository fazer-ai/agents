/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ToastProvider } from "@/client/components";
import { GoogleOAuthSection } from "@/client/components/GoogleOAuthSection";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";

// The Google connection block links the page that sets it up, and each result of the connection test
// that the operator can fix links the section of that page that fixes it. The anchors are the docs
// page's own, the same in both languages. Assertions reduce to strings BEFORE expect: a failing
// expectation holding a DOM node stalls.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const PT = "https://docs.fazer.ai/docs/agents/google";
const EN = "https://docs.fazer.ai/en/docs/agents/google";
const SETUP =
  /^(how to set up the Google connection|como configurar a conexão com o Google)$/i;
const FIX = /^(see how to fix it|ver como resolver)$/i;
const MORE = /^(learn more|saiba mais)$/i;
const RAW = "Google's own words";

type Check = { check: string; status: string; step?: string; detail?: string };

function serve(opts: { connected: boolean; email?: string; checks?: Check[] }) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.includes("/oauth/google/test")
      ? { ok: false, checks: opts.checks ?? [], calendars: [] }
      : url.includes("/oauth/google/usage")
        ? { days: [] }
        : url.includes("/oauth/google/status")
          ? {
              connected: opts.connected,
              email: opts.email,
              scopes: [],
              usedByCalendarMcp: true,
            }
          : {};
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const show = (lng: string) =>
  render(
    withI18n(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <GoogleOAuthSection entryId="1" canConnect />
        </TooltipPrimitive.Provider>
      </ToastProvider>,
      createTestI18n(lng),
    ),
  );

const hrefs = (name: RegExp) =>
  screen.queryAllByRole("link", { name }).map((a) => a.getAttribute("href"));

async function fixLinks(
  check: Check,
  email = "clinica@example.com",
  lng = "en",
  label = FIX,
) {
  serve({ connected: true, email, checks: [{ detail: RAW, ...check }] });
  show(lng);
  fireEvent.click(
    await screen.findByRole("button", {
      name: /^(test connection|testar conexão)$/i,
    }),
  );
  await waitFor(() => {
    if (!document.body.textContent?.includes(RAW)) throw new Error("not yet");
  });
  return hrefs(label);
}

describe("the Google connection block links its setup page", () => {
  for (const connected of [true, false]) {
    for (const [lng, page] of [
      ["en", EN],
      ["pt-BR", PT],
    ] as const) {
      test(`${connected ? "connected" : "not connected"}, ${lng}`, async () => {
        serve({ connected, email: "clinica@example.com" });
        show(lng);
        await waitFor(() => {
          if (
            !screen.queryByRole("button", {
              name: connected
                ? /^(disconnect|desconectar)$/i
                : /^(sign in with Google|entrar com Google)$/i,
            })
          )
            throw new Error("not yet");
        });
        expect(hrefs(SETUP)).toEqual([page]);
      });
    }
  }
});

describe("a result the operator can fix links the section that fixes it", () => {
  for (const [step, check, anchor] of [
    ["enable_service", "calendar", "#enable-apis"],
    ["agent_flag", "calendar", "#ai-agent-client"],
    ["admin_policy", "calendar", "#workspace-policy"],
    ["write_policy", "write", "#workspace-policy"],
    ["invite_policy", "invite", "#workspace-policy"],
    ["reconnect", "token", "#reconnect"],
    ["grant_calendar", "calendar", "#reconnect"],
  ] as const) {
    test(`${step} opens ${anchor}`, async () => {
      expect(await fixLinks({ check, status: "failed", step })).toEqual([
        `${EN}${anchor}`,
      ]);
    });
  }

  // Nothing lifts Google's hold on a personal account, so its link never promises a fix.
  test("a personal account opens its own section, whatever Google held, and is offered no fix", async () => {
    const got: unknown[] = [];
    for (const [step, check, lng] of [
      ["write_policy", "write", "en"],
      ["invite_policy", "invite", "en"],
      ["invite_policy", "invite", "pt-BR"],
    ] as const) {
      const more = await fixLinks(
        { check, status: "failed", step },
        "@Gmail.com",
        lng,
        MORE,
      );
      got.push({ more, fix: hrefs(FIX) });
      cleanup();
    }
    expect(got).toEqual([
      { more: [`${EN}#personal-account`], fix: [] },
      { more: [`${EN}#personal-account`], fix: [] },
      { more: [`${PT}#personal-account`], fix: [] },
    ]);
  });

  test("Portuguese opens the same section of the Portuguese page", async () => {
    expect(
      await fixLinks(
        { check: "calendar", status: "failed", step: "agent_flag" },
        "clinica@example.com",
        "pt-BR",
      ),
    ).toEqual([`${PT}#ai-agent-client`]);
  });

  test("Google not answering, and a failure with no known step, link nothing", async () => {
    const retry = await fixLinks({
      check: "calendar",
      status: "failed",
      step: "retry",
    });
    cleanup();
    const unknown = await fixLinks({ check: "write", status: "failed" });
    expect({ retry, unknown }).toEqual({ retry: [], unknown: [] });
  });

  test("Google's own words come after the link", async () => {
    await fixLinks({
      check: "invite",
      status: "failed",
      step: "invite_policy",
    });
    const text = document.body.textContent ?? "";
    const link = text.search(/see how to fix it/i);
    expect(link >= 0 && link < text.indexOf(RAW)).toBe(true);
  });
});
