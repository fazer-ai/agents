import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  botOf,
  type Holder,
  handoverWorld,
  NOBODY,
  PERSON,
  type Who,
} from "../utils/handover-world";

// What the database itself does with a handover a person asked for: the write that brings the conversation
// back to the agents, whoever makes it, gives it to the chosen one.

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
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

setDefaultTimeout(60_000);

describe.skipIf(!dbUp)("a handover asked for by a person", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `handover-request-${process.pid}`,
    });
  });
  afterAll(async () => {
    await w?.end();
    await suDb.$disconnect();
    await appDb.$disconnect();
  });
  beforeEach(() => w.reset());

  type Conv = Awaited<ReturnType<typeof w.conversation>>;
  const scoped = <T>(
    fn: Parameters<typeof runScopedOn<T>>[2],
  ): Promise<Awaited<T>> => runScopedOn(appDb, w.ctx, fn) as never;

  const ask = (c: Conv, to: Who, seconds = 60) =>
    scoped(async (db) =>
      db.handoverRequest.create({
        data: {
          tenantId: w.tenantId,
          conversationId: c.id,
          toAgentId: w.agent[to],
          toAgentName: `Agente ${to}`,
          lastHandoverId: (
            await db.conversation.findUniqueOrThrow({ where: { id: c.id } })
          ).handoverId,
          expiresAt: new Date(Date.now() + seconds * 1000),
        },
      }),
    );
  const write = (c: Conv, status: string, holder: Holder) =>
    scoped((db) =>
      db.conversation.update({
        where: { id: c.id },
        data: { status, assigneeType: holder.type, assigneeId: holder.id },
      }),
    );
  const handovers = (c: Conv) =>
    suDb.conversationHandover.findMany({
      where: { conversationId: c.id },
      orderBy: { id: "asc" },
      select: {
        id: true,
        toAgentId: true,
        fromAgentId: true,
        endReason: true,
        origin: true,
      },
    });
  const withTeam = (holder: Holder = PERSON) =>
    w.conversation(holder, { status: "open" });

  for (const [name, holder] of [
    ["nobody on it", NOBODY],
    ["the inbox's bot on it", botOf("A")],
  ] as const)
    test(`back to pending with ${name}: it is B's, in that same write`, async () => {
      const c = await withTeam();
      const request = await ask(c, "B");
      const row = await write(c, "pending", holder);
      const made = await handovers(c);
      expect(made).toEqual([
        {
          id: row.handoverId as bigint,
          toAgentId: w.agent.B,
          fromAgentId: null,
          endReason: null,
          origin: "PERSON",
        },
      ]);
      expect(
        await suDb.handoverRequest.findUnique({ where: { id: request.id } }),
      ).toMatchObject({ handoverId: row.handoverId });
    });

  test("pending with the person still on it: nothing yet, and it is B's as the person leaves", async () => {
    const c = await withTeam();
    await ask(c, "B");
    await write(c, "pending", PERSON);
    expect(await handovers(c)).toEqual([]);
    await write(c, "pending", NOBODY);
    expect(await handovers(c)).toMatchObject([{ toAgentId: w.agent.B }]);
  });

  test("written again, before the request is settled: still one handover", async () => {
    const c = await withTeam();
    await ask(c, "B");
    await write(c, "pending", NOBODY);
    await write(c, "pending", botOf("A"));
    expect(await handovers(c)).toHaveLength(1);
  });

  test("to the inbox's own agent: the handover is over as it starts, and written once", async () => {
    const c = await withTeam();
    await ask(c, "A");
    await write(c, "pending", NOBODY);
    await write(c, "pending", botOf("A"));
    expect(await handovers(c)).toMatchObject([
      { toAgentId: w.agent.A, endReason: "RETURNED" },
    ]);
  });

  test("an old `open` arriving after it ends it, and the next `pending` makes it again", async () => {
    const c = await withTeam();
    await ask(c, "B");
    await write(c, "pending", NOBODY);
    await write(c, "open", NOBODY);
    await write(c, "pending", NOBODY);
    expect(await handovers(c)).toMatchObject([
      { toAgentId: w.agent.B, endReason: "TAKEN_BY_PERSON" },
      { toAgentId: w.agent.B, endReason: null },
    ]);
  });

  test("with C already, by a handover that is open: C keeps it", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "C");
    await ask(c, "B");
    await write(c, "pending", botOf("A"));
    expect(await handovers(c)).toMatchObject([
      { toAgentId: w.agent.C, endReason: null },
    ]);
  });

  for (const [name, before] of [
    [
      "the time it had is over",
      async (c: Conv) => {
        await ask(c, "B", -1);
      },
    ],
    [
      "B was switched off",
      async (c: Conv) => {
        await ask(c, "B");
        await suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id = ${w.agent.B}`;
      },
    ],
    [
      "B only watches now",
      async (c: Conv) => {
        await ask(c, "B");
        await suDb.$executeRaw`UPDATE agents SET mode = 'monitoring' WHERE id = ${w.agent.B}`;
      },
    ],
    [
      "the inbox has no agent any more",
      async (c: Conv) => {
        await ask(c, "B");
        await suDb.$executeRaw`UPDATE inboxes SET agent_id = NULL WHERE id = ${w.inbox.X}`;
      },
    ],
    [
      "the request was given up",
      async (c: Conv) => {
        const { id } = await ask(c, "B");
        await scoped((db) => db.handoverRequest.delete({ where: { id } }));
      },
    ],
  ] as const)
    test(`${name}: the write changes only what it says`, async () => {
      const c = await withTeam();
      await before(c);
      expect(await write(c, "pending", NOBODY)).toMatchObject({
        status: "pending",
        handoverId: null,
      });
      expect(await handovers(c)).toEqual([]);
    });

  test("B deleted: its request stays, for its job to end, and starts nothing", async () => {
    const c = await withTeam();
    await ask(c, "B");
    await suDb.$executeRaw`DELETE FROM agents WHERE id = ${w.agent.B}`;
    expect(
      await suDb.handoverRequest.findUnique({
        where: { conversationId: c.id },
      }),
    ).toMatchObject({ toAgentId: null, toAgentName: "Agente B" });
    expect(await write(c, "pending", NOBODY)).toMatchObject({
      handoverId: null,
    });
    expect(await handovers(c)).toEqual([]);
  });

  test("handed to C since, and taken by a person after that: the old request makes nothing of its return", async () => {
    const c = await withTeam();
    await ask(c, "B");
    await write(c, "pending", NOBODY);
    await w.handOver(c, "B", "C");
    await write(c, "open", PERSON);
    await write(c, "pending", NOBODY);
    expect(await handovers(c)).toMatchObject([
      { toAgentId: w.agent.B, endReason: "HANDED_ON" },
      { toAgentId: w.agent.C, endReason: "TAKEN_BY_PERSON" },
    ]);
  });

  test("a handover from before the request does not stop it", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "C");
    await write(c, "open", PERSON);
    await ask(c, "B");
    await write(c, "pending", NOBODY);
    expect(await handovers(c)).toMatchObject([
      { toAgentId: w.agent.C, endReason: "TAKEN_BY_PERSON" },
      { toAgentId: w.agent.B, endReason: null },
    ]);
  });

  test("B switched off as the conversation comes back: never B's with B off, 40 times", async () => {
    for (let i = 0; i < 40; i++) {
      await suDb.$executeRaw`UPDATE agents SET enabled = true WHERE id = ${w.agent.B}`;
      const c = await withTeam();
      await ask(c, "B");
      await Promise.all([
        write(c, "pending", NOBODY),
        suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id = ${w.agent.B}`,
      ]);
      expect((await handovers(c)).filter((h) => h.endReason === null)).toEqual(
        [],
      );
    }
  });
});
