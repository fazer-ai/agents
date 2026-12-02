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
    {
      withdrawn: false,
      takenOver: false,
      claimLost: false,
      threadReadFailed: false,
    },
    "go-on",
    "nothing stands the turn down",
  ],
  [
    {
      withdrawn: false,
      takenOver: false,
      claimLost: false,
      threadReadFailed: true,
    },
    "retry",
    "a turn going on needs the thread, and a failed thread read failed the turn on main too",
  ],
  [
    {
      withdrawn: false,
      takenOver: false,
      claimLost: true,
      threadReadFailed: false,
    },
    "superseded",
    "another reply answered the burst, as on main",
  ],
  [
    {
      withdrawn: false,
      takenOver: false,
      claimLost: true,
      threadReadFailed: true,
    },
    "superseded",
    "a claim decided without the thread's words does not need the read",
  ],
  [
    {
      withdrawn: false,
      takenOver: true,
      claimLost: false,
      threadReadFailed: false,
    },
    "taken-over-unread",
    "defect 2: a person owns it after the wait, before the receipt, the summaries and the setup",
  ],
  [
    {
      withdrawn: false,
      takenOver: true,
      claimLost: false,
      threadReadFailed: true,
    },
    "retry",
    "a dispensal the claim could not check against the thread is not read as absent",
  ],
  [
    {
      withdrawn: false,
      takenOver: true,
      claimLost: true,
      threadReadFailed: false,
    },
    "superseded",
    "a duplicate settles as answered elsewhere, not as a takeover the flow log would count",
  ],
  [
    {
      withdrawn: false,
      takenOver: true,
      claimLost: true,
      threadReadFailed: true,
    },
    "superseded",
    "the claim decided without the words, and the duplicate settles as one",
  ],
  [
    {
      withdrawn: true,
      takenOver: false,
      claimLost: false,
      threadReadFailed: false,
    },
    "stale",
    "defect 2: a withdrawn run stands down before the receipt, the summaries and the setup",
  ],
  [
    {
      withdrawn: true,
      takenOver: false,
      claimLost: false,
      threadReadFailed: true,
    },
    "retry",
    "a dispensal the claim could not check against the thread is not read as absent",
  ],
  [
    {
      withdrawn: true,
      takenOver: false,
      claimLost: true,
      threadReadFailed: false,
    },
    "superseded",
    "a withdrawn duplicate still settles only its own delivery, through the claim's report",
  ],
  [
    {
      withdrawn: true,
      takenOver: false,
      claimLost: true,
      threadReadFailed: true,
    },
    "superseded",
    "the claim decided without the words, and the duplicate settles as one",
  ],
  [
    {
      withdrawn: true,
      takenOver: true,
      claimLost: false,
      threadReadFailed: false,
    },
    "stale",
    "the withdrawal is asked first, as on main, and the ownership is not read after it",
  ],
  [
    {
      withdrawn: true,
      takenOver: true,
      claimLost: false,
      threadReadFailed: true,
    },
    "retry",
    "a dispensal the claim could not check against the thread is not read as absent",
  ],
  [
    {
      withdrawn: true,
      takenOver: true,
      claimLost: true,
      threadReadFailed: false,
    },
    "superseded",
    "a duplicate settles as answered elsewhere whatever else stood it down",
  ],
  [
    {
      withdrawn: true,
      takenOver: true,
      claimLost: true,
      threadReadFailed: true,
    },
    "superseded",
    "the claim decided without the words, and the duplicate settles as one",
  ],
];

describe("the verdict at a stand-down point of the conversation-keyed fallback", () => {
  test("the table covers every combination of the reads once", () => {
    const keys = new Set(rows.map(([reads]) => JSON.stringify(reads)));
    expect({ rows: rows.length, distinct: keys.size }).toEqual({
      rows: 16,
      distinct: 16,
    });
  });

  test.each(rows)("%o is %s: %s", (reads, verdict) => {
    expect(fallbackStandDown(reads)).toBe(verdict);
  });
});
