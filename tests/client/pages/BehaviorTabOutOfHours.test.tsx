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
import {
  OUT_OF_HOURS_ACTIONS,
  type OutOfHoursChoice,
} from "@/modules/availability/away";
import { behaviorTabProps } from "./behaviorTabProps";

await import("@/client/lib/i18n");

// What happens to the messages received out of hours: the three options, and the notice of an option the
// upgrade chose, which goes away when it is kept or changed.

const realFetch = globalThis.fetch;
const stubFetch = (async () =>
  new Response(JSON.stringify({ data: [] }), {
    headers: { "content-type": "application/json" },
  })) as unknown as typeof globalThis.fetch;

const option = (value: string) =>
  screen.getByTestId(`out-of-hours-${value}`) as HTMLInputElement;

describe("the Behavior tab's choice for messages received out of hours", () => {
  beforeAll(() => {
    globalThis.fetch = stubFetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  const show = (outOfHours: OutOfHoursChoice, businessHoursId = "1") => {
    const calls: OutOfHoursChoice[] = [];
    render(
      <BehaviorTab
        {...behaviorTabProps({})}
        mode="production"
        businessHoursId={businessHoursId}
        outOfHours={outOfHours}
        setOutOfHours={(v) => calls.push(v)}
      />,
    );
    return calls;
  };

  test("the stored option is the one marked, and picking another confirms it", () => {
    const calls = show({ action: "open_for_team", unconfirmed: true });
    expect(OUT_OF_HOURS_ACTIONS.map((a) => option(a).checked)).toEqual([
      false,
      true,
      false,
    ]);
    fireEvent.click(option("note_only"));
    expect(calls).toEqual([{ action: "note_only", unconfirmed: false }]);
  });

  test("an option nobody confirmed can be kept as it is", () => {
    const calls = show({ action: "open_for_team", unconfirmed: true });
    fireEvent.click(screen.getByTestId("out-of-hours-confirm"));
    expect(calls).toEqual([{ action: "open_for_team", unconfirmed: false }]);
  });

  test("there is nothing to keep once it is confirmed, nor with no schedule", () => {
    show({ action: "open_for_team", unconfirmed: false });
    expect(screen.queryByTestId("out-of-hours-confirm")).toBeNull();
    cleanup();
    show({ action: "open_for_team", unconfirmed: true }, "");
    expect(screen.queryByTestId("out-of-hours-confirm")).toBeNull();
  });
});
