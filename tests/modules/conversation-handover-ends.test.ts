import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { AIMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Prisma } from "@/../generated/prisma/client";
import { PrismaClient } from "@/../generated/prisma/client";
import { claimOpenForHumanQueue } from "@/modules/chatwoot/human-takeover";
import { NOT_SERVED_NOTE } from "@/modules/conversations/held";
import { dbProbeFailed } from "@/tests/db-gate";
import { BOT, botOf, handoverWorld, PERSON } from "../utils/handover-world";

// A message a handover left owed is never closed with nobody knowing: the customer gets an answer, or the
// team gets the conversation, or a person already has it.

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

describe.skipIf(!dbUp)(
  "a message owed after a handover, and not answered",
  () => {
    let w: Awaited<ReturnType<typeof handoverWorld>>;
    beforeAll(async () => {
      w = await handoverWorld({
        su: suDb,
        app: appDb,
        slug: `handover-ends-${process.pid}`,
      });
    });
    beforeEach(() => w.reset());
    afterAll(async () => {
      await w?.end();
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    type Conv = Awaited<ReturnType<typeof w.conversation>>;
    // A read the message in its turn and handed the conversation to B, which has not answered yet.
    const owed = async () => {
      const c = await w.conversation(botOf("A"));
      let m1 = 0;
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        expect(await w.handOver(c, "A", "B", [m1])).toMatchObject({ ok: true });
      });
      w.says((who) => (who === "A" ? new AIMessage("") : null));
      m1 = w.say(c.number, {
        content: "quero ajuda",
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      await w.deliver(c, { message: m1 }, ["A"]);
      await w.settle1();
      w.says(null);
      expect(await states(c)).toEqual(["OWED"]);
      return { c, m1 };
    };
    const states = async (c: Conv) =>
      (await w.row(c.id)).handoverMessages.map((m) => m.state);
    const notes = (c: Conv) =>
      w.cw.notes.filter((n) => n.id === c.number).map((n) => n.content);
    const contents = (c: Conv) =>
      w.sent.filter((s) => s.conv === c.number).map((s) => s.content);
    const setB = async (contactAuth: object, more: object = {}) =>
      suDb.agent.update({
        where: { id: w.agent.B },
        data: {
          settings: {
            debounce: { enabled: true, windowSeconds: 5 },
            contactAuth: {
              enabled: true,
              denyMessage: "NEGADO",
              ...contactAuth,
            },
            ...more,
          },
        },
      });
    const RULE = { rule: { kind: "label", label: "vip" } };
    const ENDPOINT = { url: "https://203.0.113.9:9443/check" };
    const answersWith = (...replies: Array<() => Response>) => {
      let n = 0;
      w.authFetch((async () => {
        const reply = replies[Math.min(n, replies.length - 1)];
        n += 1;
        return (reply as () => Response)();
      }) as unknown as typeof fetch);
      return () => n;
    };
    const down = () => new Response("no", { status: 503 });
    const refuses = () => Response.json({ authorized: false, reason: "x9" });
    const allows = () => Response.json({ authorized: true });
    // The wait of the flush of this conversation began this long ago.
    const waitedFor = async (ms: number) => {
      const jobs = await suDb.schedulerJob.findMany({
        where: { tenantId: w.tenantId, kind: "DEBOUNCE", status: "PENDING" },
      });
      for (const job of jobs)
        await suDb.schedulerJob.update({
          where: { id: job.id },
          data: {
            payload: {
              ...(job.payload as object),
              burstStartedAt: Date.now() - ms,
              deferringSince: Date.now() - ms,
            } as Prisma.InputJsonValue,
          },
        });
    };
    const teamHasIt = async (c: Conv) => {
      expect(w.cw.at(c.number).status).toBe("open");
      expect(await states(c)).toEqual(["SETTLED"]);
      expect(contents(c)).toEqual([]);
      expect(notes(c)).toEqual([NOT_SERVED_NOTE]);
    };

    describe("B does not serve this contact", () => {
      for (const [by, arm] of [
        ["its rule", async () => setB(RULE)],
        [
          "its rule, with the hand-off of refused contacts off",
          async () => setB({ ...RULE, handoffEnabled: false }),
        ],
        [
          "the endpoint",
          async () => {
            await setB(ENDPOINT);
            answersWith(refuses);
          },
        ],
      ] as const)
        for (const beside of [false, true])
          test(`by ${by}${beside ? ", another message beside it" : ""}: the team gets it, and a note says why`, async () => {
            const { c } = await owed();
            await arm();
            if (beside) {
              const m2 = w.say(c.number, {
                content: "e outra coisa",
                message_type: 0,
                sender: { id: 77, type: "contact" },
              });
              const { payload, id } = await suDb.schedulerJob.findFirstOrThrow({
                where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
              });
              await suDb.schedulerJob.update({
                where: { id },
                data: {
                  payload: { ...(payload as object), lastMessageId: m2 },
                },
              });
            }
            await w.settle();
            await teamHasIt(c);
            const last = w.page(c.number).findLast((m) => m.message_type === 0);
            expect((await w.row(c.id)).lastHandledMessageId).toBe(
              last?.id as number,
            );
          });

      test("the endpoint does not answer once: it is asked again, and B answers", async () => {
        const { c } = await owed();
        await setB(ENDPOINT);
        const asked = answersWith(down, allows);
        await w.settle1();
        expect(await states(c)).toEqual(["OWED"]);
        expect(contents(c)).toEqual([]);
        await w.settle();
        expect(asked()).toBe(2);
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(notes(c)).toEqual([]);
      });

      test("the endpoint does not answer over a message nobody handed over: it is not asked again", async () => {
        const c = await w.conversation(botOf("A"));
        const m1 = w.say(c.number, {
          content: "oi",
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
        await w.deliver(c, { message: m1 }, ["A"]);
        await suDb.agent.update({
          where: { id: w.agent.A },
          data: {
            settings: {
              debounce: { enabled: true, windowSeconds: 5 },
              contactAuth: { enabled: true, ...ENDPOINT },
            },
          },
        });
        const asked = answersWith(down, allows);
        await w.settle();
        expect(asked()).toBe(1);
        expect(contents(c)).toEqual([]);
      });

      test("somebody else moves the conversation as it opens for the team: it opens on the next run", async () => {
        const { c } = await owed();
        await setB(RULE);
        let moves = 0;
        w.cw.onBeforeWrite((id) => {
          if (moves === 2) return;
          moves += 1;
          w.cw.move(id, { status: "snoozed" });
        });
        w.cw.onRead(async (id) => {
          if (w.cw.at(id).status === "snoozed")
            w.cw.move(id, { status: "pending" });
        });
        try {
          await w.settle1();
          expect(moves).toBe(2);
          expect(w.cw.at(c.number).status).toBe("pending");
          expect(await states(c)).toEqual(["OWED"]);
          await w.settle();
        } finally {
          w.cw.onBeforeWrite(null);
          w.cw.onRead(null);
        }
        await teamHasIt(c);
      });

      test("the endpoint never answers: the team gets it", async () => {
        const { c } = await owed();
        await setB(ENDPOINT);
        answersWith(down);
        for (let i = 0; i < 3; i++) {
          await w.settle1();
          expect(w.cw.at(c.number).status).toBe("pending");
          expect(await states(c)).toEqual(["OWED"]);
        }
        await waitedFor(6 * 60_000);
        await w.settle();
        await teamHasIt(c);
      });

      test("the message of a refused contact is delivered again: the team still gets it", async () => {
        const { c, m1 } = await owed();
        await setB({ ...RULE, handoffEnabled: false, denyMessage: "" });
        await w.deliver(c, { message: m1 }, ["B"], { deliveryId: "again" });
        expect(await states(c)).toEqual(["OWED"]);
        await w.settle();
        await teamHasIt(c);
      });
    });

    describe("the month's ceiling of the workspace is reached", () => {
      const over = async (ceiling: object, run: () => Promise<void>) => {
        const { settings } = await suDb.tenant.findUniqueOrThrow({
          where: { id: w.tenantId },
        });
        const today = new Date();
        await suDb.tenant.update({
          where: { id: w.tenantId },
          data: {
            settings: {
              ...(settings as object),
              spendCeiling: { enabled: true, monthlyInboxUsd: 1, ...ceiling },
            },
          },
        });
        await suDb.spendCostSnapshot.create({
          data: {
            tenantId: w.tenantId,
            source: "inbox",
            monthStart: new Date(
              Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1),
            ),
            costUsd: 2,
            polledAt: today,
          },
        });
        try {
          await run();
        } finally {
          await suDb.spendCostSnapshot.deleteMany({
            where: { tenantId: w.tenantId },
          });
          await suDb.tenant.update({
            where: { id: w.tenantId },
            data: { settings: settings as object },
          });
        }
      };

      test("with nothing to say to the customer and no hand-off: the team gets it", async () => {
        const { c } = await owed();
        await over({ handoffEnabled: false, overCeilingMessage: "" }, () =>
          w.settle(),
        );
        expect(contents(c)).toEqual([]);
        expect(w.cw.at(c.number).status).toBe("open");
        expect(await states(c)).toEqual(["SETTLED"]);
      });

      test("the customer is told, with no hand-off: it stays with B", async () => {
        const { c } = await owed();
        await over(
          { handoffEnabled: false, overCeilingMessage: "LIMITE" },
          () => w.settle(),
        );
        expect(contents(c)).toEqual(["LIMITE"]);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(await states(c)).toEqual(["SETTLED"]);
      });
    });

    // A person's reply opens the conversation here before Chatwoot is asked.
    describe("opened here, and Chatwoot not asked yet", () => {
      const claim = async (c: Conv) => {
        const row = await w.row(c.id);
        const until = await claimOpenForHumanQueue({
          tenantId: w.tenantId,
          instanceId: w.instanceId,
          conversationId: c.number,
          seen: {
            status: row.status,
            statusAt: row.chatwootStatusAt,
            ownershipChangedAt: row.chatwootOwnershipChangedAt,
            assigneeType: row.assigneeType,
            assigneeId: row.assigneeId,
            consoleWriteAtMessageId: row.consoleWriteAtMessageId,
          } as never,
          base: appDb,
        });
        expect(until).not.toBeNull();
      };
      const opened = async () => {
        const { c, m1 } = await owed();
        await w.deliver(c, "conversation_updated", ["A"]);
        await claim(c);
        // The conversation as it still is in Chatwoot.
        w.cw.move(c.number, {});
        await w.deliver(c, "conversation_updated", ["A"]);
        return { c, m1 };
      };
      const still = async (c: Conv) => {
        const row = await w.row(c.id);
        expect(row.status).toBe("open");
        expect(row.handover?.endedAt).toBeNull();
        expect(row.handoverMessages.map((m) => m.state)).toEqual(["OWED"]);
      };
      const over = async (c: Conv) => {
        const row = await w.row(c.id);
        expect(row.handover?.endReason).toBe("TAKEN_BY_PERSON");
        expect(row.handoverMessages.map((m) => m.state)).toEqual(["SETTLED"]);
        await w.settle();
        expect(contents(c)).toEqual([]);
      };
      const refused = async (c: Conv) => {
        await suDb.conversation.update({
          where: { id: c.id },
          data: { status: "pending", statusClaimUntil: new Date(0) },
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(await states(c)).toEqual(["SETTLED"]);
        expect((await w.row(c.id)).handover?.endedAt).toBeNull();
      };

      test("an event of the state before it, and then Chatwoot confirms: it is over, and B says nothing", async () => {
        const { c } = await opened();
        await still(c);
        w.cw.move(c.number, { status: "open" });
        await suDb.conversation.update({
          where: { id: c.id },
          data: { statusClaimStampedAt: w.cw.at(c.number).updatedAt },
        });
        await over(c);
      });

      test("an event of the state before it, and then Chatwoot refuses: B answers", async () => {
        const { c } = await opened();
        await still(c);
        await refused(c);
      });

      test("the job of B runs in between, and then Chatwoot refuses: B answers", async () => {
        const { c } = await opened();
        await w.settle1();
        await w.settle1();
        await still(c);
        await refused(c);
      });

      test("the job of B runs in between, and then Chatwoot confirms: B says nothing", async () => {
        const { c } = await opened();
        await w.settle1();
        await w.move(c, { status: "open" });
        await over(c);
      });

      test("opened while B's turn runs, and then Chatwoot refuses: B answers", async () => {
        const { c } = await owed();
        await w.deliver(c, "conversation_updated", ["A"]);
        w.duringModel(async () => {
          w.duringModel(null);
          await claim(c);
        });
        await w.settle1();
        expect(contents(c)).toEqual([]);
        await still(c);
        await refused(c);
      });

      test("opened while the contact of B is checked, and then Chatwoot refuses: B answers", async () => {
        const { c } = await owed();
        await setB(ENDPOINT);
        await w.deliver(c, "conversation_updated", ["A"]);
        let first = true;
        w.authFetch((async () => {
          if (first) await claim(c);
          first = false;
          return allows();
        }) as unknown as typeof fetch);
        await w.settle1();
        expect(first).toBe(false);
        await still(c);
        await refused(c);
      });

      test("this side dies after Chatwoot opened it: the event of the opening ends it", async () => {
        const { c } = await opened();
        await w.move(c, { status: "open" });
        await over(c);
      });

      test("a person takes it in between: it ends there", async () => {
        const { c } = await opened();
        await still(c);
        await w.move(c, { holder: PERSON });
        const row = await w.row(c.id);
        expect(row.assigneeType).toBe("User");
        await over(c);
      });

      test("a write that names the person and no status: it ends there", async () => {
        const { c } = await opened();
        await suDb.conversation.update({
          where: { id: c.id },
          data: { assigneeType: "User", assigneeId: PERSON.id },
        });
        await over(c);
      });

      test("nobody ever says what became of it: the job of B ends", async () => {
        const { c } = await opened();
        await waitedFor(6 * 60_000);
        await w.settle();
        expect(contents(c)).toEqual([]);
      });
    });

    test("B hands it on and says its last line as C starts to answer: what C is sending stays C's", async () => {
      const { c, m1 } = await owed();
      const reply = crypto.randomUUID();
      w.duringModel(async (who) => {
        if (who !== "B") return;
        w.duringModel(null);
        expect(await w.handOver(c, "B", "C", [m1])).toMatchObject({ ok: true });
      });
      w.onSend(async (who) => {
        if (who === "B")
          await suDb.handoverMessage.updateMany({
            where: { conversationId: c.id },
            data: { state: "CLAIMED", claimedReply: reply },
          });
      });
      await w.settle1();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect((await w.row(c.id)).handoverMessages).toMatchObject([
        { state: "CLAIMED", claimedReply: reply },
      ]);
    });

    test("snoozed by a person: B does not answer it, and nobody is called", async () => {
      const { c } = await owed();
      await w.move(c, { status: "snoozed" });
      await w.settle();
      expect(contents(c)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("snoozed");
    });

    test("held by a bot that is not ours: it stays with that bot", async () => {
      const { c } = await owed();
      await w.move(c, { holder: { type: "AgentBot", id: BOT.C + 50 } });
      await w.settle();
      expect(contents(c)).toEqual([]);
      expect(w.cw.at(c.number)).toMatchObject({
        status: "pending",
        assigneeId: BOT.C + 50,
      });
    });
  },
);
