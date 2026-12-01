import { describe, expect, test } from "bun:test";
import {
  limitsToForm,
  limitsToStored,
} from "@/client/pages/agents/limitsFormState";
import { readLimitsConfig } from "@/modules/agents/limits";

// The Behavior save REPLACES the `limits` block, so a key this pair drops is DELETED from the agent's
// bag on the next save. `retrySilence` has no control on the tab, and an operator who turned it off
// through the API would get it back on by saving an unrelated setting.

describe("limits form ↔ stored round trip", () => {
  test("every stored key survives the trip, the retry switch included", () => {
    const stored = {
      limits: {
        maxToolCalls: 7,
        maxHistoryTokens: 12_000,
        retrySilence: false,
        maxTurnsPerHour: 7,
        maxProactivePerDay: 4,
        allowJsonReply: true,
      },
    };
    expect(limitsToStored(limitsToForm(stored))).toEqual({
      maxToolCalls: 7,
      maxHistoryTokens: 12_000,
      retrySilence: false,
      maxTurnsPerHour: 7,
      maxProactivePerDay: 4,
      allowJsonReply: true,
    });
  });

  test("the pair covers every key the reader answers", () => {
    const read = Object.keys(readLimitsConfig({})).sort();
    const written = Object.keys(limitsToStored(limitsToForm({}))).sort();
    expect(written).toEqual(read);
  });

  test("an empty bag round-trips to the defaults", () => {
    expect(limitsToStored(limitsToForm({}))).toEqual({
      maxToolCalls: 10,
      maxHistoryTokens: null,
      retrySilence: true,
      maxTurnsPerHour: 60,
      maxProactivePerDay: 10,
      allowJsonReply: false,
    });
  });

  test("a key never set shows the default of 60, not an empty field", () => {
    expect(limitsToForm({}).maxTurnsPerHour).toBe("60");
  });

  test("an emptied turn limit is stored as 0, which reads back as no limit", () => {
    const form = { ...limitsToForm({}), maxTurnsPerHour: "" };
    const stored = limitsToStored(form);
    expect(stored.maxTurnsPerHour).toBe(0);
    expect(readLimitsConfig({ limits: stored }).maxTurnsPerHour).toBe(0);
    expect(limitsToForm({ limits: stored }).maxTurnsPerHour).toBe("");
  });

  test("an emptied proactive limit is stored as 0, which reads back as no limit", () => {
    expect(limitsToForm({}).maxProactivePerDay).toBe("10");
    const form = { ...limitsToForm({}), maxProactivePerDay: "" };
    const stored = limitsToStored(form);
    expect(stored.maxProactivePerDay).toBe(0);
    expect(readLimitsConfig({ limits: stored }).maxProactivePerDay).toBe(0);
    expect(limitsToForm({ limits: stored }).maxProactivePerDay).toBe("");
  });
});
