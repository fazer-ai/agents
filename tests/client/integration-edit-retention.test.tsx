/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { useModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import { IntegrationEditModal } from "@/client/pages/resources/IntegrationEditModal";

// A form opened before someone else turned the retention off must not turn it back on: the next sweep
// clears for good what they chose to keep.

const INTEGRATION = {
  id: "9",
  catalogType: "GENERIC",
  name: "Hook",
  credentialRef: null,
  enabled: true,
  config: {},
  inboundAuthStrategy: "HMAC_SHA256",
  inboundSecretRef: "vault:7",
  contentRetentionDays: 1,
  inboundUrl: null,
  routeTokenStatus: "absent",
};
const CATALOG = {
  catalogType: "GENERIC",
  label: "Generic webhook",
  description: "",
  defaultInboundAuth: "HMAC_SHA256",
  inboundAuthStrategies: ["HMAC_SHA256"],
  supportsInbound: true,
  tools: [],
};

const realFetch = globalThis.fetch;
const patches: Record<string, unknown>[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String((input as Request).url ?? input);
  if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
  const body = url.includes("/integrations/catalog")
    ? { catalog: [CATALOG] }
    : url.includes("/integrations/instances/")
      ? { integration: INTEGRATION }
      : url.includes("/vault")
        ? { entries: [] }
        : { tools: [] };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof globalThis.fetch;

afterEach(() => {
  cleanup();
  patches.length = 0;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function Harness() {
  const modal = useModalController<{ id?: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: open once, on mount
  useEffect(() => {
    modal.open({ id: "9" });
  }, []);
  return (
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <IntegrationEditModal modal={modal} />
      </ToastProvider>
    </TooltipPrimitive.Provider>
  );
}

const saved = async () => {
  fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));
  await waitFor(() => expect(patches.length).toBe(1));
  return patches[0] as Record<string, unknown>;
};

test("a rename leaves the retention out of the write", async () => {
  render(<Harness />);
  fireEvent.change(await screen.findByDisplayValue("Hook"), {
    target: { value: "Hook 2" },
  });
  const body = await saved();
  expect(body.name).toBe("Hook 2");
  expect(Object.hasOwn(body, "contentRetentionDays")).toBe(false);
});

test("turning it off is written as null", async () => {
  render(<Harness />);
  await screen.findByDisplayValue("Hook");
  fireEvent.click(
    screen.getByRole("switch", { name: /content of old|conteúdo/ }),
  );
  expect((await saved()).contentRetentionDays).toBe(null);
});
