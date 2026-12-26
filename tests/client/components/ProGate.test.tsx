/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { stubClientEnv } from "@/tests/utils/client-env";

// Force the Free edition BEFORE importing ProGate so its `IS_FREE` binding is true.
stubClientEnv({ IS_FREE: true, EDITION: "free" });

const { ProGate } = await import("@/client/components/ProGate");

describe("ProGate (Free edition)", () => {
  afterEach(() => cleanup());

  test("renders the upsell trigger with the given label", () => {
    render(<ProGate feature="multiTenant" triggerLabel="Create tenant" />);
    expect(
      screen.getByRole("button", { name: /create tenant/i }),
    ).toBeInTheDocument();
    // Modal starts closed: no dialog until the trigger is clicked.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("opens a modal with the upgrade CTA pointing at the hub", () => {
    render(<ProGate feature="multiTenant" triggerLabel="Create tenant" />);
    fireEvent.click(screen.getByRole("button", { name: /create tenant/i }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const cta = screen.getByRole("link", { name: /upgrade/i });
    expect(cta).toHaveAttribute("href", "https://app.fazer.ai/#/agents");
    expect(cta).toHaveAttribute("target", "_blank");
  });

  test("dismiss closes the modal without navigating", () => {
    render(<ProGate feature="multiTenant" triggerLabel="Create tenant" />);
    fireEvent.click(screen.getByRole("button", { name: /create tenant/i }));
    fireEvent.click(screen.getByRole("button", { name: /maybe later/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
