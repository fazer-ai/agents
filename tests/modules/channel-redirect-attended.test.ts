import { describe, expect, test } from "bun:test";
import { isAttended } from "@/modules/channel-redirect/attended";

describe("isAttended", () => {
  for (const [status, assigneeType, attended] of [
    ["pending", null, false],
    ["pending", "AgentBot", false],
    ["pending", "User", true],
    // Handed to the team and not picked up yet.
    ["open", null, true],
    ["open", "User", true],
    ["snoozed", null, false],
    ["snoozed", "User", true],
    // Whoever closed it stays as the assignee.
    ["resolved", "User", false],
    ["resolved", null, false],
  ] as const)
    test(`${status}, assigned to ${assigneeType ?? "nobody"}: ${attended}`, () => {
      expect(isAttended({ status, assigneeType })).toBe(attended);
    });
});
