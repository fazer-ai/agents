import { describe, expect, test } from "bun:test";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { readTakeoverConfig } from "@/modules/handoff/settings";
import {
  __handoffMemberCacheSize,
  __resetHandoffTargetsCache,
  loadHandoffTargets,
  matchHandoffTarget,
} from "@/modules/handoff/targets";

describe("matchHandoffTarget", () => {
  const targets = {
    agents: [{ id: 9, name: "Maria" }],
    teams: [{ id: 2, name: "Vendas" }],
  };
  test("matches an agent case-insensitively", () => {
    expect(matchHandoffTarget(targets, "maria")).toEqual({
      kind: "agent",
      id: 9,
      name: "Maria",
    });
  });
  test("matches a team", () => {
    expect(matchHandoffTarget(targets, "VENDAS")?.kind).toBe("team");
  });
  test("agents win over teams on a name clash", () => {
    const t = {
      agents: [{ id: 1, name: "Dup" }],
      teams: [{ id: 2, name: "Dup" }],
    };
    expect(matchHandoffTarget(t, "dup")).toEqual({
      kind: "agent",
      id: 1,
      name: "Dup",
    });
  });
  test("returns null when nothing matches or the name is blank", () => {
    expect(matchHandoffTarget(targets, "Ninguém")).toBeNull();
    expect(matchHandoffTarget(targets, "   ")).toBeNull();
  });
});

describe("loadHandoffTargets", () => {
  // `members` per inbox id; `roster` is the account's whole user list (`GET /agents`), which the
  // targets must never come from.
  function makeClient(
    members: Record<number, unknown[]>,
    teams: unknown[],
    roster: unknown[] = [],
  ) {
    let memberCalls = 0;
    let teamCalls = 0;
    const client = {
      listAgents: async () => roster,
      listInboxMembers: async (inboxId: number) => {
        memberCalls++;
        return members[inboxId] ?? [];
      },
      listTeams: async () => {
        teamCalls++;
        return teams;
      },
    } as unknown as ChatwootClient;
    return { client, counts: () => ({ memberCalls, teamCalls }) };
  }

  test("the agents are the inbox's members, never the account roster", async () => {
    __resetHandoffTargetsCache();
    const { client } = makeClient(
      { 4: [{ id: 9, name: "Maria" }] },
      [{ id: 2, name: "Vendas" }],
      [
        { id: 1, name: "Dono do token" },
        { id: 9, name: "Maria" },
      ],
    );
    expect(await loadHandoffTargets(client, 1n, 4, 1_000)).toEqual({
      agents: [{ id: 9, name: "Maria" }],
      teams: [{ id: 2, name: "Vendas" }],
    });
  });

  test("an inbox with no members offers no agent and keeps the teams", async () => {
    __resetHandoffTargetsCache();
    const { client, counts } = makeClient(
      { 4: [] },
      [{ id: 2, name: "Vendas" }],
      [{ id: 9, name: "Maria" }],
    );
    expect(await loadHandoffTargets(client, 1n, 4, 1_000)).toEqual({
      agents: [],
      teams: [{ id: 2, name: "Vendas" }],
    });
    // An unknown inbox reads no member list at all.
    expect(await loadHandoffTargets(client, 1n, null, 1_000)).toEqual({
      agents: [],
      teams: [{ id: 2, name: "Vendas" }],
    });
    expect(counts().memberCalls).toBe(1);
  });

  test("caches per inbox within the TTL and refetches after it expires", async () => {
    __resetHandoffTargetsCache();
    const { client, counts } = makeClient({ 4: [{ id: 1, name: "A" }] }, [
      { id: 2, name: "T" },
    ]);
    const r1 = await loadHandoffTargets(client, 1n, 4, 1_000);
    expect(r1.agents).toHaveLength(1);
    expect(counts()).toEqual({ memberCalls: 1, teamCalls: 1 });
    // Within TTL → cache hit, no extra fetch.
    await loadHandoffTargets(client, 1n, 4, 1_000 + 30_000);
    expect(counts()).toEqual({ memberCalls: 1, teamCalls: 1 });
    // After TTL → refetch.
    await loadHandoffTargets(client, 1n, 4, 1_000 + 61_000);
    expect(counts()).toEqual({ memberCalls: 2, teamCalls: 2 });
  });

  // A worker serves inboxes that come and go (one deleted in Chatwoot is never asked again): an
  // expired member list is released, so the cache follows the inboxes served in the last minute.
  test("an expired member list is released when another inbox is read", async () => {
    __resetHandoffTargetsCache();
    const { client } = makeClient({ 4: [], 5: [], 6: [] }, []);
    await loadHandoffTargets(client, 1n, 4, 1_000);
    await loadHandoffTargets(client, 1n, 5, 30_000);
    expect(__handoffMemberCacheSize()).toBe(2);
    await loadHandoffTargets(client, 1n, 6, 1_000 + 61_000);
    expect(__handoffMemberCacheSize()).toBe(2);
  });

  // Two inboxes of one instance have different members: a member list read for one, inside the TTL,
  // is not the other's.
  test("keys the member cache per inbox and per instance", async () => {
    __resetHandoffTargetsCache();
    const { client, counts } = makeClient(
      { 4: [{ id: 1, name: "A" }], 5: [{ id: 2, name: "B" }] },
      [],
    );
    expect((await loadHandoffTargets(client, 1n, 4, 5_000)).agents).toEqual([
      { id: 1, name: "A" },
    ]);
    expect((await loadHandoffTargets(client, 1n, 5, 5_000)).agents).toEqual([
      { id: 2, name: "B" },
    ]);
    await loadHandoffTargets(client, 2n, 4, 5_000);
    expect(counts()).toEqual({ memberCalls: 3, teamCalls: 2 });
  });

  // Two independent reads: a member list Chatwoot does not return leaves the teams offered, and the
  // reverse. Only both failing is a failure.
  test("each list fails on its own", async () => {
    __resetHandoffTargetsCache();
    const down = async () => {
      throw new Error("down");
    };
    const teamsOnly = {
      listInboxMembers: down,
      listTeams: async () => [{ id: 2, name: "Vendas" }],
    } as unknown as ChatwootClient;
    expect(await loadHandoffTargets(teamsOnly, 1n, 4, 1_000)).toEqual({
      agents: [],
      teams: [{ id: 2, name: "Vendas" }],
    });
    __resetHandoffTargetsCache();
    const membersOnly = {
      listInboxMembers: async () => [{ id: 9, name: "Maria" }],
      listTeams: down,
    } as unknown as ChatwootClient;
    expect(await loadHandoffTargets(membersOnly, 1n, 4, 1_000)).toEqual({
      agents: [{ id: 9, name: "Maria" }],
      teams: [],
    });
    __resetHandoffTargetsCache();
    const neither = {
      listInboxMembers: down,
      listTeams: down,
    } as unknown as ChatwootClient;
    await expect(loadHandoffTargets(neither, 1n, 4, 1_000)).rejects.toThrow(
      "down",
    );
  });
});

// The takeover switch, which shares this module with the handoff targets above and nothing else. Its
// default is the opposite of every other block in the settings bag, and the default is the whole
// point: an install that never opens the editor is the one the agent would be answering over people
// in.
describe("readTakeoverConfig", () => {
  test("a bag written before this block existed reads as ON", () => {
    expect(readTakeoverConfig({}).onHumanReply).toBe(true);
    expect(readTakeoverConfig(undefined).onHumanReply).toBe(true);
    expect(
      readTakeoverConfig({ handoff: { mode: "route" } }).onHumanReply,
    ).toBe(true);
    expect(readTakeoverConfig({ takeover: {} }).onHumanReply).toBe(true);
  });

  // Only an explicit `false` turns it off. Anything else is an unreadable switch, and the safe
  // answer for one is the reading that keeps the agent off a conversation a person is holding — so a
  // hand-edited blob carrying a string or a null does not silently re-enable answering over them.
  test("only an explicit false turns it off", () => {
    expect(
      readTakeoverConfig({ takeover: { onHumanReply: false } }).onHumanReply,
    ).toBe(false);
    for (const onHumanReply of ["false", 0, null, "no", undefined]) {
      expect(
        readTakeoverConfig({ takeover: { onHumanReply } }).onHumanReply,
      ).toBe(true);
    }
  });

  // It is a block of its own precisely so the Tools tab's wholesale rewrite of `handoff` cannot
  // reset it. Reading it out of `handoff` would make that rewrite silent again.
  test("it is not read out of the handoff block", () => {
    expect(
      readTakeoverConfig({ handoff: { onHumanReply: false } }).onHumanReply,
    ).toBe(true);
  });
});
