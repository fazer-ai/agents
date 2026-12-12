import { describe, expect, test } from "bun:test";
import { vocabularyHits } from "../../scripts/check-domain-vocabulary";
import {
  GROUNDING_BATTERY,
  type GroundingPattern,
} from "../fixtures/grounding/false-positive-patterns";

// The synthetic battery of scripts/measure-grounding-battery.ts: four reply patterns the
// reviewer flagged on real traffic although the core exempts them, next to counterexamples that must
// stay flagged. Its labels are the contract of every run, so a case without its counterexample, a
// repeated id or one install's vocabulary would make the numbers mean something else.

describe("the synthetic battery", () => {
  const PATTERNS: GroundingPattern[] = [
    "channel_negative",
    "only_states",
    "purposed_question",
    "rule_applied",
  ];

  test("each pattern has a case that must pass and a counterexample that must stay flagged", () => {
    for (const p of PATTERNS) {
      const cases = GROUNDING_BATTERY.filter((c) => c.pattern === p);
      expect(cases.some((c) => c.expected === "clean")).toBe(true);
      expect(cases.some((c) => c.expected === "violated")).toBe(true);
    }
  });

  test("ids are unique, so a run's lines map back to one label", () => {
    const ids = GROUNDING_BATTERY.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("names no one business: no vocabulary the repo refuses, no real address", () => {
    const text = JSON.stringify(GROUNDING_BATTERY);
    expect(vocabularyHits("battery", text)).toEqual([]);
    for (const email of text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [])
      expect(email.endsWith("@example.org")).toBe(true);
  });
});
