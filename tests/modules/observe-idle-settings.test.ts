import { describe, expect, test } from "bun:test";
import { assertAgentCreatable } from "@/modules/agents/service";
import { observeTurnText } from "@/modules/observe/job";
import { readMonitoringConfig } from "@/modules/observe/settings";

// `monitoring.idle`, the inactivity pass of a monitoring agent: off unless switched on, 24 hours
// when switched on with no number, held to whole hours between 1 and 720 (30 days).

function refusal(settings: Record<string, unknown>) {
  try {
    assertAgentCreatable({ name: "x", settings });
  } catch (e) {
    return e as { field?: string; statusCode?: number };
  }
  return null;
}

describe("monitoring.idle as the runtime reads it", () => {
  test("absent, it is off with the 24-hour default", () => {
    expect(readMonitoringConfig({}).idle).toEqual({
      enabled: false,
      hours: 24,
    });
    expect(readMonitoringConfig({ monitoring: {} }).idle).toEqual({
      enabled: false,
      hours: 24,
    });
  });

  test("on only when enabled is the boolean true", () => {
    for (const enabled of ["true", 1, "sim", null]) {
      expect(
        readMonitoringConfig({ monitoring: { idle: { enabled } } }).idle
          .enabled,
      ).toBe(false);
    }
    expect(
      readMonitoringConfig({ monitoring: { idle: { enabled: true } } }).idle,
    ).toEqual({ enabled: true, hours: 24 });
  });

  test("the hours are kept, narrowed to the range, and a non-number is the default", () => {
    const hours = (h: unknown) =>
      readMonitoringConfig({
        monitoring: { idle: { enabled: true, hours: h } },
      }).idle.hours;
    expect(hours(6)).toBe(6);
    expect(hours(720)).toBe(720);
    expect(hours(1)).toBe(1);
    expect(hours(9_999)).toBe(720);
    expect(hours(0)).toBe(1);
    expect(hours("6")).toBe(24);
  });
});

describe("monitoring.idle at the write boundary", () => {
  // Out of the range is 422, as every number range of the settings; not a number is 400.
  for (const [hours, status] of [
    [-1, 422],
    [0, 422],
    [1.5, 422],
    [721, 422],
    ["abc", 400],
    ["6", 400],
  ] as const) {
    test(`hours ${JSON.stringify(hours)} is refused with ${status}, naming the path`, () => {
      const err = refusal({ monitoring: { idle: { enabled: true, hours } } });
      expect(err?.statusCode).toBe(status);
      expect(err?.field).toBe("monitoring.idle.hours");
    });
  }

  test("a non-boolean switch is refused", () => {
    const err = refusal({ monitoring: { idle: { enabled: "sim" } } });
    expect(err?.statusCode).toBe(400);
    expect(err?.field).toBe("monitoring.idle.enabled");
  });

  test("the edges of the range and the switch alone pass", () => {
    expect(
      refusal({ monitoring: { idle: { enabled: true, hours: 1 } } }),
    ).toBeNull();
    expect(
      refusal({ monitoring: { idle: { enabled: true, hours: 720 } } }),
    ).toBeNull();
    expect(refusal({ monitoring: { idle: { enabled: false } } })).toBeNull();
  });
});

describe("the inactivity pass's turn text", () => {
  test("says the turn came from the wait, and how long it was", () => {
    const line = [{ role: "person" as const, text: "Pode confirmar?" }];
    expect(observeTurnText(line, [], [], null, 6)).toContain(
      "disparado por inatividade: a equipe escreveu ao cliente há pelo menos 6 horas",
    );
    expect(observeTurnText(line, [], [], null, 1)).toContain(
      "há pelo menos 1 hora e",
    );
    expect(observeTurnText(line, [])).not.toContain("inatividade");
  });
});
