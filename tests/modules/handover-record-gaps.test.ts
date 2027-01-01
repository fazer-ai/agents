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
import { bindInbox } from "@/modules/chatwoot/management";
import {
  previewAgentStop,
  previewInboxChange,
} from "@/modules/conversations/held-preview";
import { passedOn } from "@/modules/debounce/owed";
import { dbProbeFailed } from "@/tests/db-gate";
import { botOf, handoverWorld, NOBODY } from "../utils/handover-world";

// What a handover records, and what it costs, in the conversations that had none: answered before the
// marks kept per message, never handed over, or with nobody assigned when the inbox changes agents.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
let queries: string[] = [];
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
      queries.push(e.query);
    });
    app = logged as unknown as PrismaClient;
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

setDefaultTimeout(60_000);

describe.skipIf(!dbUp)("the handover record", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `handover-record-${process.pid}`,
    });
  });
  afterAll(async () => {
    await w?.end();
    await suDb.$disconnect();
    await appDb.$disconnect();
  });
  beforeEach(() => w.reset());

  type Conv = Awaited<ReturnType<typeof w.conversation>>;
  const debounceOff = () =>
    suDb.agent.update({
      where: { id: w.agent.A },
      data: { settings: { debounce: { enabled: false } } },
    });

  describe("handed over from outside a turn, answered before the marks kept per message", () => {
    // Two messages, the first as the scalars alone left it: nothing per message says what became of it.
    const before = async (marks: {
      lastRepliedMessageId?: "first";
      lastHandledMessageId?: "first";
      replyClaimFloorMessageId?: "first";
    }) => {
      const c = await w.conversation();
      const say = (content: string) =>
        w.say(c.number, {
          content,
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
      const first = say("oi");
      const second = say("e o preço?");
      await suDb.conversation.update({
        where: { id: c.id },
        data: {
          ...Object.fromEntries(Object.keys(marks).map((k) => [k, first])),
          lastInboundMessageId: second,
          lastInboundAt: new Date(),
        },
      });
      return { c, first, second };
    };

    for (const [name, marks] of [
      [
        "no message of it marked yet",
        { lastRepliedMessageId: "first", lastHandledMessageId: "first" },
      ],
      [
        "the marks beginning after it",
        {
          lastRepliedMessageId: "first",
          lastHandledMessageId: "first",
          replyClaimFloorMessageId: "first",
        },
      ],
    ] as const)
      test(`${name}: only the one with no answer is owed`, async () => {
        const { c, first, second } = await before(marks);
        expect(await w.handOver(c, "A", "B", [first, second])).toMatchObject({
          ok: true,
          owed: [second],
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

    test("marked from the first on, the second skipped by the last reply: it is owed", async () => {
      const { c, first, second } = await before({
        lastRepliedMessageId: "first",
        lastHandledMessageId: "first",
        replyClaimFloorMessageId: "first",
      });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastRepliedMessageId: second + 1 },
      });
      expect(await w.handOver(c, "A", "B", [first, second])).toMatchObject({
        ok: true,
        owed: [second],
      });
    });

    test("the first closed by a decision of silence, the second answered since: the first is owed", async () => {
      const { c, first, second } = await before({
        lastHandledMessageId: "first",
        replyClaimFloorMessageId: "first",
      });
      await suDb.replyDispensal.create({
        data: {
          tenantId: w.tenantId,
          conversationId: c.id,
          fromMessageId: null,
          toMessageId: first,
        },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId: w.tenantId,
          conversationId: c.id,
          messageId: second,
          reason: "CLAIMED",
        },
      });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastRepliedMessageId: second },
      });
      expect(await w.handOver(c, "A", "B", [first, second])).toMatchObject({
        ok: true,
        owed: [first],
      });
    });

    test("owed by B since a first handover: handed on from outside, it is still owed", async () => {
      const { c, first } = await before({ lastHandledMessageId: "first" });
      expect(await w.handOver(c, "A", "B", [first])).toMatchObject({
        owed: [first],
      });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastRepliedMessageId: first },
      });
      expect(await w.handOver(c, "B", "C", [first])).toMatchObject({
        ok: true,
        owed: [first],
      });
    });

    for (const [name, marks] of [
      ["no message marked yet", { lastHandledMessageId: "first" }],
      [
        "the marks beginning after it",
        { lastHandledMessageId: "first", replyClaimFloorMessageId: "first" },
      ],
    ] as const)
      test(`read and left with no answer, ${name}: it is owed`, async () => {
        const { c, first, second } = await before(marks);
        expect(await w.handOver(c, "A", "B", [first, second])).toMatchObject({
          ok: true,
          owed: [first, second],
        });
      });
  });

  describe("a conversation never handed over", () => {
    const READS = /^SELECT (.*?) FROM "public"\."(\w+)"/s;
    const reads = () =>
      queries.flatMap((q) => {
        const [, columns = "", table = ""] = READS.exec(q) ?? [];
        return [{ columns, table }];
      });
    const handoverId = (r: { columns: string; table: string }) =>
      r.table === "conversations" && r.columns.includes('"handover_id"');

    // Each time the turn asks who answers reads the handover once. With the debounce on, the flush asks once
    // more. A number that grows here is a cost every turn of every conversation pays.
    for (const [debounce, asks] of [
      ["off", 5],
      ["on", 6],
    ] as const)
      test(`debounce ${debounce}: a turn touches the handover tables ${asks} times, all to ask who answers`, async () => {
        if (debounce === "off") await debounceOff();
        const c = await w.conversation();
        queries = [];
        await w.write(c, "Qual o preço?");
        if (debounce === "on") await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
        const touching = (table: string) =>
          queries.filter((q) => new RegExp(`\\b${table}\\b`).test(q));
        expect({
          conversation_handovers: touching("conversation_handovers").length,
          handover_messages: touching("handover_messages").length,
        }).toEqual({ conversation_handovers: asks, handover_messages: 0 });
        expect(
          reads().filter(
            (r) =>
              r.table === "conversation_handovers" &&
              r.columns.includes('"to_agent_id"'),
          ),
        ).toHaveLength(asks);
        // The id alone, asked of a row every turn already reads.
        expect(
          reads().filter(
            (r) => handoverId(r) && r.columns.split(",").length <= 2,
          ),
        ).toEqual([]);
      });

    test("whether it went on to another agent is one query", async () => {
      const c = await w.conversation();
      queries = [];
      const on = await runScopedOn(appDb, w.ctx, (db) =>
        passedOn(db, {
          conversationDbId: c.id,
          as: { agentId: w.agent.A, handoverId: null },
        }),
      );
      expect(on).toBe(false);
      expect(
        reads().filter((r) =>
          ["conversations", "conversation_handovers"].includes(r.table),
        ),
      ).toHaveLength(1);
    });
  });

  describe("the inbox goes to C: the number of the conversations with nobody assigned", () => {
    const preview = () =>
      previewInboxChange(w.ctx, w.inbox.X, w.agent.C, appDb);
    const waiting = async (
      minutes: number,
      holder: Parameters<typeof w.conversation>[0] = NOBODY,
    ): Promise<Conv> => {
      const c = await w.conversation(holder);
      await w.write(c, "Qual o preço?");
      await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastInboundAt: new Date(Date.now() - minutes * 60_000) },
      });
      return c;
    };

    test("the one whose customer waits is C's, and is counted; the quiet one is not", async () => {
      await w.conversation(NOBODY);
      const c = await waiting(1);
      expect(await preview()).toEqual({ count: 1, goesTo: "agent" });
      await bindInbox(
        w.ctx,
        w.inbox.X,
        w.agent.C,
        { makeClient: w.makeClient as never },
        appDb,
      );
      await w.settle();
      expect(w.answers(c.number)).toEqual(["C"]);
    });

    test("one waiting for longer goes to the team, and each is counted on its side", async () => {
      await waiting(1);
      await waiting(30);
      expect(await preview()).toEqual({
        count: 1,
        goesTo: "team",
        toAgent: 1,
      });
    });

    test("one C's own bot already has does not move", async () => {
      const c = await w.conversation(botOf("C"));
      await suDb.conversation.update({
        where: { id: c.id },
        data: {
          lastInboundMessageId: 1,
          lastInboundAt: new Date(Date.now() - 60_000),
        },
      });
      expect(await preview()).toMatchObject({ count: 0 });
    });

    test("C stops, having left one in A's inbox: A's own that nobody has is not among those that move", async () => {
      await w.conversation(botOf("C"));
      await waiting(1);
      expect(await previewAgentStop(w.ctx, w.agent.C, appDb)).toMatchObject({
        count: 1,
        goesTo: "agent",
      });
    });

    test("C in test, and never activated there: it goes to the team alone", async () => {
      await suDb.agent.update({
        where: { id: w.agent.C },
        data: { mode: "test" },
      });
      await waiting(1);
      expect(await preview()).toEqual({ count: 1, goesTo: "team" });
    });

    describe("C only sends this inbox's customers to the web chat", () => {
      beforeEach(async () => {
        const { chatwootInboxId } = await suDb.inbox.findUniqueOrThrow({
          where: { id: w.inbox.X },
        });
        await suDb.agent.update({
          where: { id: w.agent.C },
          data: {
            settings: {
              channelRedirect: { enabled: true, entryInboxId: chatwootInboxId },
            },
          },
        });
      });

      for (const [name, holder] of [
        ["nobody has", NOBODY],
        ["A's bot has", botOf("A")],
      ] as const)
        test(`one ${name}, its customer waiting: the number says the team, and the team gets it`, async () => {
          const c = await waiting(1, holder);
          expect(await preview()).toEqual({ count: 1, goesTo: "team" });
          await bindInbox(
            w.ctx,
            w.inbox.X,
            w.agent.C,
            { makeClient: w.makeClient as never },
            appDb,
          );
          await w.settle();
          expect(
            await suDb.conversation.findUniqueOrThrow({
              where: { id: c.id },
              select: { status: true },
            }),
          ).toEqual({ status: "open" });
          expect(w.answers(c.number)).toEqual([]);
        });
    });

    // Its marks say the message is answered: only the record of the handover says it is not.
    for (const [minutes, goesTo, answeredBy] of [
      [1, "agent", ["C"]],
      [30, "team", []],
    ] as const)
      for (const [name, holder] of [
        ["nobody has", NOBODY],
        ["A's bot has", botOf("A")],
      ] as const)
        test(`one ${name}, owed since a handover that is over, its customer waiting for ${minutes} min: the number says the ${goesTo}`, async () => {
          const c = await w.conversation(holder);
          const message = await w.write(c, "Qual o preço?");
          expect(await w.handOver(c, "A", "B", [message])).toMatchObject({
            owed: [message],
          });
          expect(await w.handOver(c, "B", "A")).toMatchObject({ ok: true });
          await suDb.schedulerJob.deleteMany({
            where: { tenantId: w.tenantId },
          });
          await suDb.conversation.update({
            where: { id: c.id },
            data: {
              lastHandledMessageId: message,
              lastInboundAt: new Date(Date.now() - minutes * 60_000),
            },
          });
          expect(await preview()).toEqual({ count: 1, goesTo });
          await bindInbox(
            w.ctx,
            w.inbox.X,
            w.agent.C,
            { makeClient: w.makeClient as never },
            appDb,
          );
          await w.settle();
          expect(w.answers(c.number)).toEqual([...answeredBy]);
          expect(w.cw.at(c.number).status).toBe(
            goesTo === "team" ? "open" : "pending",
          );
        });

    test("nobody waiting: the change moves nothing", async () => {
      await w.conversation(NOBODY);
      expect(await preview()).toMatchObject({ count: 0 });
    });
  });
});
