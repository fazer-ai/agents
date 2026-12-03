import { describe, expect, test } from "bun:test";
import {
  ALERT_CATEGORIES,
  categoryOfSignal,
  channelTakesSignal,
  compactSelection,
  DEFAULT_ALERT_CATEGORIES,
  expandSelection,
  signalsOfCategory,
} from "@/modules/instance-health/categories";
import {
  SIGNALS,
  schedulerDoneSignal,
  schedulerFailedSignal,
  schedulerStalledSignal,
  THROUGHPUT_KINDS,
} from "@/modules/instance-health/signals";

// The categories an instance alert channel is set up with: which signals each one stands for, which
// ones a new channel starts with, and how a channel's stored selection decides what it hears.

const ALL = SIGNALS.map((s) => s.name);
const kind = THROUGHPUT_KINDS[0] as (typeof THROUGHPUT_KINDS)[number];

describe("alert categories", () => {
  test("every signal belongs to exactly one category, and no category is empty (catches a signal no category can select)", () => {
    const seen = ALERT_CATEGORIES.flatMap((c) => signalsOfCategory(c));
    expect(seen.sort()).toEqual([...ALL].sort());
    for (const c of ALERT_CATEGORIES) {
      expect(signalsOfCategory(c).length).toBeGreaterThan(0);
    }
  });

  test("the default leaves out the per-kind rates and keeps what pages (catches a new channel paging on throughput)", () => {
    const taken = expandSelection({
      categories: DEFAULT_ALERT_CATEGORIES,
      signals: [],
    });
    for (const k of THROUGHPUT_KINDS) {
      expect(taken.has(schedulerDoneSignal(k))).toBe(false);
      expect(taken.has(schedulerFailedSignal(k))).toBe(false);
      expect(taken.has(schedulerStalledSignal(k))).toBe(true);
    }
    expect(taken.has("event_loop_p99_ms")).toBe(true);
    expect(taken.has("chatwoot_pending_oldest_ms")).toBe(true);
    expect(taken.has("pool_waiters:main")).toBe(true);
  });

  test("the rates have a category of their own, so they can still be chosen (catches the rates becoming unselectable)", () => {
    const rates = categoryOfSignal(schedulerDoneSignal(kind));
    expect(rates).toBeDefined();
    expect(categoryOfSignal(schedulerFailedSignal(kind))).toBe(rates);
    expect(DEFAULT_ALERT_CATEGORIES).not.toContain(rates);
  });
});

describe("what a channel hears", () => {
  const table: [
    string,
    { categories: string[]; signals: string[] },
    string,
    boolean,
  ][] = [
    [
      "stored before categories, all",
      { categories: [], signals: [] },
      schedulerDoneSignal(kind),
      true,
    ],
    [
      "stored before categories, a list",
      { categories: [], signals: ["event_loop_p99_ms"] },
      "event_loop_p99_ms",
      true,
    ],
    [
      "stored before categories, a list, another signal",
      { categories: [], signals: ["event_loop_p99_ms"] },
      "ingress_lag_p95_ms",
      false,
    ],
    [
      "a category, its signal",
      { categories: ["database"], signals: [] },
      "lock_timeouts_per_min",
      true,
    ],
    [
      "a category, another category's signal",
      { categories: ["database"], signals: [] },
      "event_loop_p99_ms",
      false,
    ],
    [
      "a category plus a signal",
      { categories: ["database"], signals: ["event_loop_p99_ms"] },
      "event_loop_p99_ms",
      true,
    ],
    [
      "an unknown signal",
      { categories: ["database"], signals: [] },
      "retired_signal",
      false,
    ],
  ];
  for (const [name, sel, signal, want] of table) {
    test(`${name}: ${signal} → ${want}`, () => {
      expect(channelTakesSignal(sel, signal)).toBe(want);
    });
  }
});

describe("selection round trip", () => {
  test("whole categories fold back into categories and the rest stays as signals (catches an edit that widens or narrows a channel)", () => {
    const set = new Set([
      ...signalsOfCategory("database"),
      "event_loop_p99_ms",
      schedulerDoneSignal(kind),
    ]);
    const sel = compactSelection(set);
    expect(sel.categories.sort()).toEqual(["database", "process"]);
    expect(sel.signals).toEqual([schedulerDoneSignal(kind)]);
    expect([...expandSelection(sel)].sort()).toEqual([...set].sort());
  });

  test("a stored list expands to exactly its signals (catches a channel stored before categories gaining signals)", () => {
    const sel = {
      categories: [],
      signals: ["event_loop_p99_ms", "ingress_lag_p95_ms"],
    };
    expect([...expandSelection(sel)].sort()).toEqual(
      ["event_loop_p99_ms", "ingress_lag_p95_ms"].sort(),
    );
    expect(
      [...expandSelection({ categories: [], signals: [] })].sort(),
    ).toEqual([...ALL].sort());
  });
});
