/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { ObservationSection } from "@/client/pages/agents/ObservationSection";
import {
  type ObservationState,
  observationToForm,
} from "@/client/pages/agents/observationFormState";

// "Who is attending" in Behavior's Observation (docs/chatwoot.md, "Who is attending"): it fences
// customer bursts only, so under `on_resolve`, which arms none, the select is disabled and says why.
// Assertions reduce to strings and booleans before expect, so a failure never serializes a DOM node.

afterEach(() => {
  cleanup();
});

function renderSection(settings: unknown): () => ObservationState {
  let latest = observationToForm(settings);
  function Harness() {
    const [observation, setObservation] = useState<ObservationState>(() =>
      observationToForm(settings),
    );
    latest = observation;
    return (
      <ObservationSection
        observation={observation}
        setObservation={setObservation}
      />
    );
  }
  render(
    <MemoryRouter>
      <ThemeProvider>
        <ToastProvider>
          <TooltipProvider>
            <Harness />
          </TooltipProvider>
        </ToastProvider>
      </ThemeProvider>
    </MemoryRouter>,
  );
  return () => latest;
}

const select = () =>
  screen.getByLabelText("Who is attending") as HTMLSelectElement;

describe("who is attending, on the editor", () => {
  test("per-message analysis offers the three values and stores the choice", () => {
    const state = renderSection({ monitoring: { analysis: "incremental" } });
    expect(select().disabled).toBe(false);
    expect(select().value).toBe("any");
    fireEvent.change(select(), { target: { value: "human" } });
    expect(state().attendedBy).toBe("human");
    expect(
      screen.queryByText(
        /The final pass on resolve and team notes always run/,
      ) !== null,
    ).toBe(true);
  });

  test("on resolve only, the select is disabled and says it does not apply", () => {
    renderSection({
      monitoring: { analysis: "on_resolve", attendedBy: "human" },
    });
    expect(select().disabled).toBe(true);
    expect(
      screen.queryByText(/not when this agent looks only at the resolve/) !==
        null,
    ).toBe(true);
  });
});
