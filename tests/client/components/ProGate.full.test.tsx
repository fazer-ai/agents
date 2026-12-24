/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { stubClientEnv } from "@/tests/utils/client-env";

// Force the Full edition (IS_FREE false) BEFORE importing ProGate so this suite holds
// whatever edition the run is for. Guards the invariant that Pro/master builds never
// surface the upsell.
stubClientEnv({ IS_FREE: false, EDITION: "full" });

const { ProGate } = await import("@/client/components/ProGate");

describe("ProGate (Full edition)", () => {
  afterEach(() => cleanup());

  test("renders nothing", () => {
    const { container } = render(<ProGate feature="multiTenant" />);
    expect(container).toBeEmptyDOMElement();
  });
});
