/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { until } from "@/tests/utils/poll";

// Switching a tool's acted-when declaration off asks which agents' rules name it before it turns the
// switch off. The answer belongs to the editor that asked: arriving after that editor closed and
// another tool opened, it must not touch the other tool's switch.

const { ToolEditModal } = await import(
  "@/client/pages/resources/ToolEditModal"
);
const { ToastProvider, useModalController } = await import(
  "@/client/components"
);

const realFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

function tool(id: string, name: string) {
  return {
    id,
    name,
    label: name,
    description: null,
    method: "POST",
    urlTemplate: "https://8.8.8.8/pedido",
    allowedHosts: ["8.8.8.8"],
    headers: {},
    inputSchema: {},
    outputSchema: {},
    query: {},
    body: {},
    credentialRef: null,
    enabled: true,
    ackEnabled: false,
    ackMessage: null,
    actedWhen: { path: "status", equals: "confirmed" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

let openWith: (id: string | null) => void = () => undefined;

function Harness() {
  const modal = useModalController<{ id?: string }>();
  useEffect(() => {
    openWith = (id) => {
      if (id === null) modal.close();
      else modal.open({ id });
    };
  }, [modal]);
  return (
    <ToolEditModal
      modal={modal as unknown as Parameters<typeof ToolEditModal>[0]["modal"]}
      onSaved={() => undefined}
    />
  );
}

function actedSwitch(): HTMLElement {
  const label = Array.from(document.querySelectorAll("label")).find((l) =>
    /excuse turn review rules/i.test(l.textContent ?? ""),
  ) as HTMLLabelElement | undefined;
  const sw = label?.htmlFor ? document.getElementById(label.htmlFor) : null;
  if (!sw) throw new Error("no acted-when switch");
  return sw;
}

test("a late answer for the tool whose editor closed leaves the next tool's switch alone", async () => {
  let releaseA: (r: Response) => void = () => undefined;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (/\/v1\/tools\/1\/references/.test(url))
      return new Promise<Response>((r) => {
        releaseA = r;
      });
    if (/\/v1\/tools\/1(\?|$)/.test(url)) return json({ tool: tool("1", "a") });
    if (/\/v1\/tools\/2(\?|$)/.test(url)) return json({ tool: tool("2", "b") });
    return json({ items: [], entries: [], agents: [] });
  }) as unknown as typeof fetch;

  render(
    <ToastProvider>
      <Harness />
    </ToastProvider>,
  );
  act(() => openWith("1"));
  await waitFor(() =>
    expect(actedSwitch().getAttribute("aria-checked")).toBe("true"),
  );
  act(() => actedSwitch().click());
  act(() => openWith(null));
  act(() => openWith("2"));
  await waitFor(() =>
    expect(actedSwitch().getAttribute("aria-checked")).toBe("true"),
  );

  const late = json({
    references: { agents: [], turnRuleAgents: [], kanban: [] },
  });
  releaseA(late);
  await until("tool A's references read", () => late.bodyUsed);
  await act(async () => {
    await Promise.resolve();
  });
  expect(actedSwitch().getAttribute("aria-checked")).toBe("true");
});
