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

// The switch that answers the out-of-hours messages at the opening: the sentence under it says what
// happens to them in the state it is in.

const realFetch = globalThis.fetch;
const stubFetch = (async () =>
  new Response(JSON.stringify({ data: [] }), {
    headers: { "content-type": "application/json" },
  })) as unknown as typeof globalThis.fetch;

const LABEL = /^(Answer at the opening|Responder na abertura)$/;
const ANSWERED = /(are answered when|são respondidas quando)/;
const NOT_ANSWERED = /(are not answered when|não são respondidas quando)/;

describe("the Behavior tab's switch for answering at the opening", () => {
  beforeAll(() => {
    globalThis.fetch = stubFetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  for (const on of [true, false]) {
    test(`${on ? "on" : "off"}: says so, and hands the form the flipped value`, () => {
      const calls: unknown[] = [];
      render(
        <BehaviorTab
          {...behaviorTabProps({})}
          mode="production"
          resumeAtOpening={on}
          setResumeAtOpening={(v) => calls.push(v)}
        />,
      );
      const text = document.getElementById("availability")?.textContent ?? "";
      expect(NOT_ANSWERED.test(text)).toBe(!on);
      expect(ANSWERED.test(text.replace(NOT_ANSWERED, ""))).toBe(on);
      const toggle = screen.getByLabelText(LABEL);
      expect(toggle.getAttribute("aria-checked")).toBe(String(on));
      fireEvent.click(toggle);
      expect(calls).toEqual([!on]);
    });
  }
});
