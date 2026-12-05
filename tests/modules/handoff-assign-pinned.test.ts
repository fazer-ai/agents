import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import type { HandoffConfig } from "@/modules/handoff/settings";
import { __resetHandoffTargetsCache } from "@/modules/handoff/targets";
import { applyTurnLimitHandoff } from "@/modules/turn-limit/handoff";
import { dbProbeFailed } from "@/tests/db-gate";
import { flowLogRows } from "../utils/flowlog";

// The transfers the runtime makes on its own (turn limit, guardrail, skip hand-over, failed turn,
// rejected document) assign the operator's pinned target through `assignPinnedTarget`. A pinned agent
// is assigned only when Chatwoot confirms they are a member of the conversation's inbox: otherwise
// (not a member, or a membership that cannot be read) the conversation still opens, is left to
// Chatwoot's routing, and the flow log says why.

const INSTANCE = 11n;
const pinnedAgent = (targetAgentId: number): HandoffConfig => ({
  mode: "pinned",
  targetAgentId,
  targetTeamId: null,
  targetInstanceId: null,
  instructions: null,
});

// A Chatwoot whose conversation 5 lives in inbox 4, with the given members; `inbox: null` answers a
// conversation read with an error, `members: null` the member read.
function fakeChatwoot(opts: {
  members: Array<{ id: number; name: string }> | null;
  inbox?: number | null;
}) {
  const calls: Array<[string, unknown[]]> = [];
  const client = {
    toggleStatus: async (...args: unknown[]) => {
      calls.push(["toggleStatus", args]);
    },
    assignToAgent: async (...args: unknown[]) => {
      calls.push(["assignToAgent", args]);
    },
    assignTeam: async (...args: unknown[]) => {
      calls.push(["assignTeam", args]);
    },
    getConversation: async (id: number) => {
      calls.push(["getConversation", [id]]);
      if (opts.inbox === null) throw new Error("chatwoot down");
      return { id, status: "open", inbox_id: opts.inbox ?? 4 };
    },
    listInboxMembers: async (inboxId: number) => {
      calls.push(["listInboxMembers", [inboxId]]);
      if (opts.members === null) throw new Error("chatwoot down");
      return opts.members;
    },
  } as unknown as ChatwootClient;
  return { client, calls };
}

describe("assignPinnedTarget", () => {
  beforeEach(() => __resetHandoffTargetsCache());

  test("a pinned agent who is a member of the conversation's inbox is assigned", async () => {
    const { client, calls } = fakeChatwoot({ members: [{ id: 7, name: "A" }] });
    const out = await assignPinnedTarget({
      client,
      conversationId: 5,
      instanceId: INSTANCE,
      handoff: pinnedAgent(7),
      logLabel: "test",
    });
    expect(out).toBe("agent");
    expect(calls).toContainEqual(["listInboxMembers", [4]]);
    expect(calls).toContainEqual(["assignToAgent", [5, 7]]);
  });

  test("a pinned agent outside the conversation's inbox is not assigned", async () => {
    const { client, calls } = fakeChatwoot({ members: [{ id: 9, name: "B" }] });
    const out = await assignPinnedTarget({
      client,
      conversationId: 5,
      instanceId: INSTANCE,
      handoff: pinnedAgent(7),
      logLabel: "test",
    });
    expect(out).toBe("routing");
    expect(calls.map((c) => c[0])).not.toContain("assignToAgent");
  });

  test("an inbox with no members assigns no pinned agent", async () => {
    const { client, calls } = fakeChatwoot({ members: [] });
    expect(
      await assignPinnedTarget({
        client,
        conversationId: 5,
        instanceId: INSTANCE,
        handoff: pinnedAgent(7),
        logLabel: "test",
      }),
    ).toBe("routing");
    expect(calls.map((c) => c[0])).not.toContain("assignToAgent");
  });

  // An unconfirmed pin is never written: someone outside the inbox would not see the conversation.
  test("a conversation whose inbox, or its member list, cannot be read assigns nobody", async () => {
    for (const opts of [
      { members: [{ id: 7, name: "A" }], inbox: null },
      { members: null },
    ]) {
      __resetHandoffTargetsCache();
      const { client, calls } = fakeChatwoot(opts);
      expect(
        await assignPinnedTarget({
          client,
          conversationId: 5,
          instanceId: INSTANCE,
          handoff: pinnedAgent(7),
          logLabel: "test",
        }),
      ).toBe("routing");
      expect(calls.map((c) => c[0])).not.toContain("assignToAgent");
    }
  });

  test("whoever is asked last, after the membership read, can still call the write off", async () => {
    const { client, calls } = fakeChatwoot({ members: [{ id: 7, name: "A" }] });
    expect(
      await assignPinnedTarget({
        client,
        conversationId: 5,
        instanceId: INSTANCE,
        handoff: pinnedAgent(7),
        stillWanted: async () => {
          calls.push(["stillWanted", []]);
          return false;
        },
        logLabel: "test",
      }),
    ).toBe("withdrawn");
    const order = calls.map((c) => c[0]);
    expect(order.indexOf("stillWanted")).toBeGreaterThan(
      order.indexOf("listInboxMembers"),
    );
    expect(order).not.toContain("assignToAgent");
  });

  test("a pinned team is assigned without asking for members", async () => {
    const { client, calls } = fakeChatwoot({ members: [] });
    expect(
      await assignPinnedTarget({
        client,
        conversationId: 5,
        instanceId: INSTANCE,
        handoff: { ...pinnedAgent(0), targetAgentId: null, targetTeamId: 3 },
        logLabel: "test",
      }),
    ).toBe("team");
    expect(calls.map((c) => c[0])).toEqual(["assignTeam"]);
  });
});

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

describe.skipIf(!dbUp)(
  "a turn-limit transfer with a pinned agent outside the inbox",
  () => {
    let tenantId = 0n;
    beforeAll(async () => {
      tenantId = (
        await suDb.tenant.create({
          data: { name: "Pinned", slug: `pinned-member-${process.pid}` },
        })
      ).id;
    });
    afterAll(async () => {
      await suDb.tenant.deleteMany({ where: { id: tenantId } });
      await su?.$disconnect();
      await app?.$disconnect();
    });
    beforeEach(() => __resetHandoffTargetsCache());

    const run = async (members: Array<{ id: number; name: string }> | null) => {
      const { client, calls } = fakeChatwoot({ members });
      const turnId = crypto.randomUUID();
      const opened = await applyTurnLimitHandoff({
        client,
        conversationId: 5,
        instanceId: INSTANCE,
        handoff: pinnedAgent(7),
        flow: { tenantId, turnId, source: "inbox", base: appDb },
      });
      const lines = await flowLogRows(suDb, {
        where: { tenantId, turnId },
        orderBy: { id: "asc" },
        select: { stage: true, level: true, detail: true },
      });
      return { opened, calls, lines };
    };

    test("opens the conversation, assigns nobody, and the flow log names the reason", async () => {
      const { opened, calls, lines } = await run([{ id: 9, name: "B" }]);
      expect(opened).toBe(true);
      expect(calls).toContainEqual(["toggleStatus", [5, "open"]]);
      expect(calls.map((c) => c[0])).not.toContain("assignToAgent");
      expect(lines as unknown[]).toContainEqual({
        stage: "handoff",
        level: "warn",
        detail: {
          outcome: "pinned_not_inbox_member",
          via: "turn limit handoff",
          agentId: 7,
          inboxId: 4,
        },
      });
      expect(
        lines.find(
          (l) =>
            (l.detail as { outcome?: string } | null)?.outcome ===
            "turn_limit_handoff",
        )?.detail,
      ).toEqual({
        outcome: "turn_limit_handoff",
        assigned: "routing",
      });
    });

    test("an unreadable member list opens, assigns nobody, and says so", async () => {
      const { calls, lines } = await run(null);
      expect(calls.map((c) => c[0])).not.toContain("assignToAgent");
      expect(lines as unknown[]).toContainEqual({
        stage: "handoff",
        level: "warn",
        detail: {
          outcome: "pinned_membership_unreadable",
          via: "turn limit handoff",
          agentId: 7,
          inboxId: 4,
        },
      });
    });

    test("a member is assigned, with no such line", async () => {
      const { calls, lines } = await run([{ id: 7, name: "A" }]);
      expect(calls).toContainEqual(["assignToAgent", [5, 7]]);
      expect(
        lines.some(
          (l) =>
            (l.detail as { outcome?: string } | null)?.outcome ===
            "pinned_not_inbox_member",
        ),
      ).toBe(false);
    });
  },
);
