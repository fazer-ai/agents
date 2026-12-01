/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BehaviorTab } from "@/client/pages/agents/BehaviorTab";
import { behaviorTabProps } from "./behaviorTabProps";

await import("@/client/lib/i18n");

// The switch that lets an agent send JSON to the customer: last in the execution limits, off unless
// stored on, handing the form the flipped value with the other limits as they were, and absent from a
// watcher's screen, whose runs write nothing to the customer.

const realFetch = globalThis.fetch;
const stubFetch = (async () =>
  new Response(JSON.stringify({ data: [] }), {
    headers: { "content-type": "application/json" },
  })) as unknown as typeof globalThis.fetch;

const LABEL = /^(Allow replies with JSON|Permitir respostas em JSON)$/;
const LIMITS = {
  maxToolCalls: "10",
  maxHistoryTokens: "",
  retrySilence: true,
  maxTurnsPerHour: "60",
  maxProactivePerDay: "10",
  allowJsonReply: false,
};

describe("the Behavior tab's JSON reply switch", () => {
  beforeAll(() => {
    globalThis.fetch = stubFetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("off by default, and the last control of the execution limits", () => {
    render(
      <BehaviorTab
        {...behaviorTabProps({})}
        mode="production"
        limits={LIMITS}
      />,
    );
    const toggle = screen.getByLabelText(LABEL);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const section = document.getElementById("limits");
    const switches = section?.querySelectorAll('[role="switch"]') ?? [];
    expect(switches[switches.length - 1]).toBe(toggle);
  });

  test("turning it on hands the form the new value and leaves the other limits as they were", () => {
    const calls: unknown[] = [];
    render(
      <BehaviorTab
        {...behaviorTabProps({})}
        mode="production"
        limits={LIMITS}
        setLimits={(v) => calls.push(v)}
      />,
    );
    fireEvent.click(screen.getByLabelText(LABEL));
    expect(calls).toEqual([{ ...LIMITS, allowJsonReply: true }]);
  });

  test("a stored on shows on", () => {
    render(
      <BehaviorTab
        {...behaviorTabProps({})}
        mode="production"
        limits={{ ...LIMITS, allowJsonReply: true }}
      />,
    );
    expect(screen.getByLabelText(LABEL).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  test("a watcher's screen does not draw it", () => {
    render(
      <BehaviorTab
        {...behaviorTabProps({})}
        mode="monitoring"
        limits={LIMITS}
      />,
    );
    expect(screen.queryByLabelText(LABEL)).toBeNull();
  });
});
