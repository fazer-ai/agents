import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type ScopedDb } from "@/lib/tenancy";
import {
  loadedResponder,
  responderOf,
  responderSelect,
} from "@/modules/conversations/responder";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The answer itself: each way of naming the inbox, and what an inbox, an agent or a bot that is
// missing gives. The conversation is mirrored on inbox 81, whose agent has a bot; inbox 82's agent has
// one only on another account; nobody answers 83.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let queries = 0;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    const logged = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
      log: [{ emit: "event", level: "query" }],
    });
    logged.$on("query", (e) => {
      if (
        /^SELECT .*"(inboxes|chatwoot_agent_bots|conversations|conversation_handovers)"/s.test(
          e.query,
        )
      )
        queries++;
    });
    await logged.$queryRaw`SELECT 1`;
    app = logged as unknown as PrismaClient;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

describe.skipIf(!dbUp)("responderOf", () => {
  const CONV = 8100;
  let tenantId = 0n;
  let instanceId = 0n;
  let conversationDbId = 0n;
  const agents: bigint[] = [];
  const inboxes: bigint[] = [];
  const read = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(appDb, { tenantId, userId: null, role: "TENANT_ADMIN" }, fn);
  const conversation = (conversationId: number | null = CONV) => ({
    tenantId,
    instanceId,
    conversationId,
  });

  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "RO", slug: `responder-of-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 81,
        baseUrl: "https://chat.responder-of.example",
      })
    ).id;
    for (const name of ["bot here", "bot on another account"])
      agents.push(
        (
          await suDb.agent.create({
            data: { tenantId, name, systemPrompt: "x", modelConfig: {} },
          })
        ).id,
      );
    const otherAccount = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 82,
      baseUrl: "https://chat.responder-of.example",
    });
    for (const [chatwootInstanceId, agentId, chatwootAgentBotId] of [
      [instanceId, agents[0] as bigint, 810],
      [otherAccount.id, agents[1] as bigint, 820],
    ] as const)
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId,
          agentId,
          chatwootAgentBotId,
          accessToken: "enc-token",
          webhookSecret: "enc",
          webhookRouteTokenHash: `responder-of-${chatwootAgentBotId}-${process.pid}`,
          name: "bot",
        },
      });
    for (const [i, agentId] of [agents[0], agents[1], null].entries())
      inboxes.push(
        (
          await suDb.inbox.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootInboxId: 81 + i,
              name: `inbox ${81 + i}`,
              agentId,
            },
          })
        ).id,
      );
    conversationDbId = (
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: CONV,
          inboxId: inboxes[0],
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${CONV}`,
          lastEventAt: new Date(),
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (tenantId)
      for (const table of [
        "conversations",
        "inboxes",
        "chatwoot_agent_bots",
        "agents",
        "chatwoot_instances",
        "tenants",
      ])
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE ${table === "tenants" ? "id" : "tenant_id"} = ${tenantId}`,
        );
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("the payload's inbox and the mirrored one are answered apart", async () => {
    const [payload, byRow, mirrored] = await read(async (db) => [
      await responderOf(db, { conversation: conversation(), payload: 82 }),
      await responderOf(db, {
        conversation: { id: conversationDbId },
        stored: inboxes[0] as bigint,
      }),
      await responderOf(db, {
        conversation: conversation(),
        stored: "mirrored",
      }),
    ]);
    expect(payload?.agentId).toBe(agents[1] as bigint);
    expect(byRow?.agentId).toBe(agents[0] as bigint);
    expect(mirrored?.agentId).toBe(agents[0] as bigint);
  });

  test("the bot is the answering agent's on that account, or null", async () => {
    const bots = await read(async (db) => {
      const out = [];
      for (const payload of [81, 82, 83])
        out.push(
          (
            await responderOf(
              db,
              { conversation: conversation(), payload },
              { botOn: instanceId },
            )
          ).bot,
        );
      return out;
    });
    expect(bots).toEqual([
      { chatwootAgentBotId: 810, accessToken: "enc-token" },
      null,
      null,
    ]);
  });

  test("an inbox nobody answers is not an inbox that does not exist", async () => {
    const want = { inbox: { name: true } } as const;
    const [unbound, unknown, unmirrored, unnamed] = await read(async (db) => [
      await responderOf(
        db,
        { conversation: conversation(), payload: 83 },
        want,
      ),
      await responderOf(
        db,
        { conversation: conversation(), payload: 89 },
        want,
      ),
      await responderOf(
        db,
        { conversation: conversation(8199), stored: "mirrored" },
        want,
      ),
      await responderOf(
        db,
        { conversation: conversation(null), stored: "mirrored" },
        want,
      ),
    ]);
    expect(unbound).toEqual({
      agentId: null,
      inboxAgentId: null,
      handover: null,
      inbox: { name: "inbox 83" },
      bot: null,
    });
    const missing = {
      agentId: null,
      inboxAgentId: null,
      handover: null,
      inbox: null,
      bot: null,
    };
    expect([unknown, unmirrored, unnamed]).toEqual([missing, missing, missing]);
  });

  test("one query for the agent and one for its handover, one more for the bot, and none for an unanswered inbox's", async () => {
    const cost = async (payload: number, botOn?: bigint) => {
      const before = queries;
      await read((db) =>
        responderOf(db, { conversation: conversation(), payload }, { botOn }),
      );
      return queries - before;
    };
    expect(await cost(81)).toBe(2);
    expect(await cost(81, instanceId)).toBe(3);
    expect(await cost(83, instanceId)).toBe(2);
  });

  test("with the inbox already read, only the handover is asked for", async () => {
    const before = queries;
    const answer = await read((db) =>
      responderOf(db, {
        conversation: conversation(),
        read: { id: inboxes[0] as bigint, agentId: agents[0] as bigint },
      }),
    );
    expect(queries - before).toBe(1);
    expect(answer).toMatchObject({ agentId: agents[0], handover: null });
  });

  test("a conversation read with `responderSelect` is answered with no other read", async () => {
    const row = await read((db) =>
      db.conversation.findUnique({
        where: { id: conversationDbId },
        select: { id: true, ...responderSelect({ name: true }) },
      }),
    );
    expect(loadedResponder(row)).toEqual({
      agentId: agents[0] as bigint,
      inboxAgentId: agents[0] as bigint,
      handover: null,
      inbox: { name: "inbox 81" },
      bot: null,
    });
    expect(loadedResponder({ inbox: null, handover: null }).agentId).toBeNull();
    expect(loadedResponder(null).agentId).toBeNull();
  });
});
