import { describe, expect, test } from "bun:test";
import {
  markRunning,
  markSettled,
  whenSettled,
} from "@/modules/scheduler/running";

describe("whenSettled", () => {
  test("resolves at once for a row with no handler running here", async () => {
    let settled = false;
    await whenSettled(990_001n).then(() => {
      settled = true;
    });
    expect(settled).toBe(true);
  });

  // A dead letter that waits on it reads what the run recorded on its way out, so it has to wait for
  // the handler itself to return, not for the run's deadline.
  test("waits for a running row's handler to return", async () => {
    const id = 990_002n;
    markRunning(id);
    let settled = false;
    const waiting = whenSettled(id).then(() => {
      settled = true;
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(settled).toBe(false);
    markSettled(id);
    await waiting;
    expect(settled).toBe(true);
  });
});
