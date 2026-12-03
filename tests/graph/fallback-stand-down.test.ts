import { describe, expect, test } from "bun:test";
import {
  type FallbackStandDownReads,
  type FallbackStandDownVerdict,
  fallbackStandDown,
} from "@/graph/fallback-stand-down";

// Every combination of what the reads at a stand-down point of the conversation-keyed fallback can
// find, with the verdict each one gets and why.
const rows: ReadonlyArray<
  [FallbackStandDownReads, FallbackStandDownVerdict, string]
> = [
  [
    { withdrawn: false, takenOver: false, claimLost: false },
    "go-on",
    "nothing stands the turn down",
  ],
  [
    { withdrawn: false, takenOver: false, claimLost: true },
    "superseded",
    "another reply answered the burst, as on main",
  ],
  [
    { withdrawn: false, takenOver: true, claimLost: false },
    "taken-over-unread",
    "defect 2: a person owns it after the wait, before the receipt, the summaries and the setup",
  ],
  [
    { withdrawn: false, takenOver: true, claimLost: true },
    "superseded",
    "a duplicate settles as answered elsewhere, as on main, where the claim came before the ownership",
  ],
  [
    { withdrawn: true, takenOver: false, claimLost: false },
    "stale",
    "defect 2: a withdrawn run stands down before the receipt, the summaries and the setup",
  ],
  [
    { withdrawn: true, takenOver: false, claimLost: true },
    "superseded",
    "a withdrawn duplicate settles only its own delivery, as on main, where the claim came first",
  ],
  [
    { withdrawn: true, takenOver: true, claimLost: false },
    "stale",
    "the withdrawal is asked first, as on main, and the ownership is not read after it",
  ],
  [
    { withdrawn: true, takenOver: true, claimLost: true },
    "superseded",
    "a duplicate settles as answered elsewhere whatever else stood it down",
  ],
];

describe("the verdict at a stand-down point of the conversation-keyed fallback", () => {
  test("the table covers every combination of the reads once", () => {
    const keys = new Set(rows.map(([reads]) => JSON.stringify(reads)));
    expect({ rows: rows.length, distinct: keys.size }).toEqual({
      rows: 8,
      distinct: 8,
    });
  });

  test.each(rows)("%o is %s: %s", (reads, verdict) => {
    expect(fallbackStandDown(reads)).toBe(verdict);
  });
});
