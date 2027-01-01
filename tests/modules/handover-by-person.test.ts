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
import type { CannotTake } from "@/modules/conversations/handover-taker";
import { dbProbeFailed } from "@/tests/db-gate";
import { handoverWorld, INBOX, type Who } from "../utils/handover-world";

// A conversation a person hands to another agent, or gives back to the inbox's.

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
  } catch (e) {
    dbProbeFailed(e);
  }
}
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;
const run = dbUp ? describe : describe.skip;
setDefaultTimeout(60_000);

run("a conversation handed over by a person", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({ su: suDb, app: appDb, slug: "by-person" });
  });
  afterAll(async () => {
    await w?.end();
    await suDb.$disconnect();
    await appDb.$disconnect();
  });
  beforeEach(() => w.reset());

  const set = (who: Who, data: object) =>
    suDb.agent.update({ where: { id: w.agent[who] }, data });
  const closesHoursOf = async (who: Who) => {
    const { id } = await suDb.businessHours.create({
      data: {
        tenantId: w.tenantId,
        name: `Nunca agora ${who}`,
        timezone: "UTC",
        windows: [
          {
            day: (new Date().getUTCDay() + 3) % 7,
            start: "09:00",
            end: "10:00",
          },
        ],
      },
    });
    await set(who, { businessHoursId: id });
  };
  const PERSON_ASKS = { userId: null };

  describe("an agent that cannot take it is refused, with the reason", () => {
    // The last three are about answering right now, which only a person asks for.
    const CANNOT: Record<
      CannotTake,
      [(who: Who) => Promise<unknown>, boolean]
    > = {
      "voice-agent": [(who) => set(who, { kind: "voice" }), true],
      off: [(who) => set(who, { enabled: false }), true],
      "only-watches": [(who) => set(who, { mode: "monitoring" }), true],
      "no-bot": [
        (who) =>
          suDb.chatwootAgentBot.deleteMany({
            where: { agentId: w.agent[who] },
          }),
        true,
      ],
      "cannot-run": [
        (who) =>
          set(who, {
            modelConfig: { provider: "openai", model: "gpt-4o-mini" },
          }),
        true,
      ],
      "only-redirects": [
        (who) =>
          set(who, {
            settings: {
              channelRedirect: {
                enabled: true,
                entryInboxId: INBOX.X,
                widgetInboxId: INBOX.Y,
              },
            },
          }),
        false,
      ],
      "test-mode": [(who) => set(who, { mode: "test" }), false],
      "outside-schedule": [closesHoursOf, false],
    };
    for (const [reason, [breaks, always]] of Object.entries(CANNOT))
      test(reason, async () => {
        const c = await w.conversation();
        await breaks("B");
        expect(await w.handOver(c, "A", "B", [], PERSON_ASKS)).toEqual({
          ok: false,
          reason: reason as CannotTake,
        });
        expect((await w.row(c.id)).handover).toBeNull();
        expect((await w.handOver(c, "A", "B")).ok).toBe(!always);
      });

    test("in test, and activated there: it takes it", async () => {
      const c = await w.conversation();
      await set("B", { mode: "test" });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { testActivatedAt: new Date() },
      });
      expect((await w.handOver(c, "A", "B", [], PERSON_ASKS)).ok).toBe(true);
    });

    test("an agent of another account, or deleted, does not exist here", async () => {
      const c = await w.conversation();
      await suDb.agent.delete({ where: { id: w.agent.B } });
      expect(await w.handOver(c, "A", "B", [], PERSON_ASKS)).toEqual({
        ok: false,
        reason: "no-such-agent",
      });
    });
  });

  test("the handover says who asked", async () => {
    const byPerson = await w.conversation();
    await w.handOver(byPerson, "A", "B", [], PERSON_ASKS);
    expect((await w.row(byPerson.id)).handover?.origin).toBe("PERSON");
    const byAgent = await w.conversation();
    await w.handOver(byAgent, "A", "B");
    expect((await w.row(byAgent.id)).handover?.origin).toBe("AGENT");
  });
});
