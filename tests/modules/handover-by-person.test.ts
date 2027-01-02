import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@/../generated/prisma/client";
import { SsrfError } from "@/lib/ssrf";
import {
  getHandoverOptions,
  type SeenHolder,
} from "@/modules/conversations/handover-options";
import {
  handOverByPerson,
  handoverRequestHandler,
} from "@/modules/conversations/handover-request";
import type { CannotTake } from "@/modules/conversations/handover-taker";
import { getConversationDetail } from "@/modules/conversations/service";
import { claimReplyBurst } from "@/modules/debounce/watermark";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { conversationHandoverOptions } from "@/modules/mcp/read";
import { conversationHandover } from "@/modules/mcp/write-conversations";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import {
  BOT,
  botOf,
  FOREIGN_BOT,
  type Holder,
  handoverWorld,
  INBOX,
  NOBODY,
  PERSON,
  type Who,
} from "../utils/handover-world";
import { personData } from "../utils/person";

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
const outside = AsyncLocalStorage.snapshot();
// Runs it the first time only.
const once = (fn: () => Promise<void>) => {
  let ran = false;
  return async () => {
    if (ran) return;
    ran = true;
    await fn();
  };
};
const run = dbUp ? describe : describe.skip;
setDefaultTimeout(60_000);

run("a conversation handed over by a person", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  let ana = 0n;
  beforeAll(async () => {
    w = await handoverWorld({ su: suDb, app: appDb, slug: "by-person" });
    ana = (
      await suDb.user.create({
        data: personData({
          tenantId: w.tenantId,
          email: `ana-${w.tenantId}@example.com`,
          name: "Ana",
          role: "TENANT_ADMIN",
          passwordHash: "x",
        }),
      })
    ).id;
  });
  afterAll(async () => {
    await suDb.user.deleteMany({ where: { id: ana } });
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
  const breaksTokenOf = (who: Who) =>
    suDb.chatwootAgentBot.updateMany({
      where: { agentId: w.agent[who] },
      data: { accessToken: "not one of ours" },
    });
  const breaksHoursOf = async (who: Who) => {
    await closesHoursOf(who);
    await suDb.businessHours.updateMany({
      where: { tenantId: w.tenantId, name: `Nunca agora ${who}` },
      data: { timezone: "Not/AZone" },
    });
  };
  const PERSON_ASKS = { userId: null, via: "user" } as const;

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
      // Its key is not the one the token was stored with.
      "bot-unreadable": [(who) => breaksTokenOf(who), true],
      "not-checked": [(who) => breaksHoursOf(who), false],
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

  describe("what the next agent is left owing", () => {
    const owedTo = async (c: { id: bigint }) =>
      (
        await suDb.handoverMessage.findMany({
          where: { conversationId: c.id, state: "OWED" },
          orderBy: { messageId: "asc" },
        })
      ).map((m) => m.messageId);

    test("what was owed already goes along, unread by whoever hands it on", async () => {
      const c = await w.conversation();
      await w.handOver(c, "A", "B", [501]);
      expect(await w.handOver(c, "B", "C", [], PERSON_ASKS)).toMatchObject({
        ok: true,
        owed: [501],
      });
      expect(await owedTo(c)).toEqual([501]);
    });

    test("a reply on its way to a message answers the ones before it", async () => {
      const c = await w.conversation();
      await suDb.messageReplyClaim.create({
        data: {
          tenantId: w.tenantId,
          conversationId: c.id,
          messageId: 502,
          reason: "CLAIMED",
        },
      });
      expect(
        await w.handOver(c, "A", "B", [501, 502, 503], PERSON_ASKS),
      ).toMatchObject({ ok: true, owed: [503] });
    });

    test("one left owing after the agent read the page is not answered apart from the next", async () => {
      const c = await w.conversation();
      await w.handOver(c, "A", "B", [501]);
      const { handoverId } = await w.row(c.id);
      expect(
        await claimReplyBurst({
          tenantId: w.tenantId,
          conversationDbId: c.id,
          toMessageId: 502,
          maxHandledAllowed: null,
          messageIds: [502],
          initiatedBy: "automatic",
          as: { agentId: w.agent.B, handoverId },
          reply: crypto.randomUUID(),
          newestSeen: 502,
          base: appDb,
        }),
      ).toEqual({ won: false, reason: "partial" });
      expect(await owedTo(c)).toEqual([501]);
    });
  });

  // A request of its own, even when a test sends it from inside a turn.
  const person = (c: { id: bigint }, to: Who, seen?: SeenHolder) =>
    outside(() =>
      handOverByPerson(
        { ...w.ctx, userId: ana },
        c.id,
        w.agent[to],
        { makeClient: w.makeClient as never },
        appDb,
        seen,
      ),
    );
  const says = (c: { number: number }, content = "Qual o preço?") =>
    w.say(c.number, {
      content,
      message_type: 0,
      sender: { id: 77, type: "contact" },
    });
  const handoverOf = async (c: { id: bigint }) => (await w.row(c.id)).handover;
  const requests = () =>
    suDb.handoverRequest.count({ where: { tenantId: w.tenantId } });
  const debounce = (on: boolean) =>
    Promise.all(
      (["A", "B", "C"] as const).map((who) =>
        set(who, { settings: { debounce: { enabled: on, windowSeconds: 5 } } }),
      ),
    );
  const NOW = { outcome: "handed-over", answersNow: true } as const;
  const NEXT = { outcome: "handed-over", answersNow: false } as const;

  describe("the customer's message is off the newest page, under the team's notes", () => {
    const notes = (c: { number: number }, many: number) => {
      for (let i = 0; i < many; i++)
        w.say(c.number, {
          content: "anotação",
          message_type: 2,
        });
    };
    const first = async (c: { id: bigint }) =>
      (
        await getHandoverOptions(
          w.ctx,
          c.id,
          { makeClient: w.makeClient as never },
          appDb,
        )
      ).first;

    for (const many of [25, 130])
      test(`${many} of them: the agent answers it now`, async () => {
        const c = await w.conversation(PERSON, { status: "open" });
        await w.write(c, "Qual o preço?");
        notes(c, many);
        expect(await first(c)).toBe("answers-now");
        expect(await person(c, "B")).toEqual(NOW);
        await w.settle();
        expect((await w.row(c.id)).handoverMessages).toHaveLength(1);
      });

    test("two of them, one on each page: both are left to the agent", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c, "oi");
      notes(c, 19);
      says(c);
      notes(c, 5);
      expect(await person(c, "B")).toEqual(NOW);
      expect((await w.row(c.id)).handoverMessages).toHaveLength(2);
    });

    test("answered by a colleague further back: nobody waits", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      await w.write(c, "Qual o preço?");
      w.say(c.number, {
        content: "R$ 10",
        message_type: 1,
        sender: { id: 9, type: "user" },
      });
      notes(c, 30);
      expect(await first(c)).toBe("waits-for-next");
      expect(await person(c, "B")).toEqual(NEXT);
    });
  });

  test("the inbox's bot is not on it in Chatwoot: a conversation the team has goes to nobody, and the list says so", async () => {
    const c = await w.conversation(PERSON, { status: "open" });
    const ours = await w.conversation();
    w.cw.attached.set(INBOX.X, null);
    const blocked = async (of: { id: bigint }) =>
      (
        await getHandoverOptions(
          w.ctx,
          of.id,
          { makeClient: w.makeClient as never },
          appDb,
        )
      ).blocked;
    expect(await blocked(c)).toBe("inbox-not-attached");
    await expect(person(c, "B")).rejects.toMatchObject({
      translationKey: "errors.returnAgentNotAttached",
    });
    expect(w.cw.at(c.number)).toMatchObject({
      status: "open",
      assigneeType: "User",
    });
    // One the agents have does not go through Chatwoot.
    expect(await blocked(ours)).toBeNull();
    expect((await person(ours, "B")).outcome).toBe("handed-over");
  });

  test("a command typed while the team had it is not a message waiting", async () => {
    const c = await w.conversation(PERSON, { status: "open" });
    says(c, " /Teste ");
    const { first } = await getHandoverOptions(
      w.ctx,
      c.id,
      { makeClient: w.makeClient as never },
      appDb,
    );
    expect(first).toBe("waits-for-next");
    expect(await person(c, "B")).toEqual(NEXT);
    await w.settle();
    expect(w.answers(c.number)).toEqual([]);
  });

  describe("a conversation an agent has", () => {
    test("with a message nobody answered yet: the new agent answers it, once", async () => {
      const c = await w.conversation();
      await w.write(c, "Qual o preço?");
      expect(await person(c, "B")).toEqual(NOW);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      await w.write(c, "E o prazo?");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B", "B"]);
    });

    test("with nothing waiting: it answers the next message, and nothing before", async () => {
      const c = await w.conversation();
      await w.write(c, "oi");
      await w.settle();
      expect(await person(c, "B")).toEqual(NEXT);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
      await w.write(c, "E o prazo?");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "B"]);
    });

    test("a message its agent chose not to answer is not answered again", async () => {
      const c = await w.conversation();
      w.says(w.silence("A", { reason: "acknowledged", detail: "agradeceu" }));
      await w.write(c, "obrigado");
      await w.settle();
      w.says(null);
      expect(await person(c, "B")).toEqual(NEXT);
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
    });

    test("there, to C, and back to the inbox's agent", async () => {
      const c = await w.conversation();
      expect(await person(c, "B")).toEqual(NEXT);
      expect(await person(c, "C")).toEqual(NEXT);
      await w.write(c, "oi");
      await w.settle();
      expect(await person(c, "A")).toEqual(NEXT);
      expect(await handoverOf(c)).toMatchObject({ endReason: "RETURNED" });
      await w.write(c, "oi de novo");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["C", "A"]);
    });

    test("owed by one agent, it goes along to the next, also after the goodbye of the first", async () => {
      const c = await w.conversation();
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        const m = Number(w.page(c.number).at(-1)?.id);
        await w.handOver(c, "A", "B", [m]);
      });
      await w.write(c, "Qual o preço?");
      await w.settle1();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(await person(c, "C")).toEqual(NOW);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "C"]);
    });

    test("the agent that has it is refused, and so is one that cannot take it", async () => {
      const c = await w.conversation();
      await set("B", { enabled: false });
      expect(person(c, "A")).rejects.toMatchObject({
        statusCode: 409,
        translationKey: "errors.handoverSameAgent",
      });
      expect(person(c, "B")).rejects.toMatchObject({
        statusCode: 409,
        translationKey: "errors.handoverAgentOff",
      });
      await Bun.sleep(0);
    });

    test("held by another vendor's bot, or in an inbox with no agent: refused", async () => {
      const theirs = await w.conversation({
        type: "AgentBot",
        id: FOREIGN_BOT,
      });
      await expect(person(theirs, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverAnotherBot",
      });
      const c = await w.conversation();
      await suDb.inbox.update({
        where: { id: w.inbox.X },
        data: { agentId: null },
      });
      await expect(person(c, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverNoInboxAgent",
      });
    });
  });

  describe("a conversation the team has", () => {
    const TEAM: Array<[string, Holder, string]> = [
      ["a person has it", PERSON, "open"],
      ["nobody has it", NOBODY, "open"],
      ["a person has it, pending", PERSON, "pending"],
      ["it is resolved", NOBODY, "resolved"],
    ];
    for (const [name, holder, status] of TEAM)
      for (const on of [true, false])
        for (const to of ["B", "A"] as const)
          test(`${name}, debounce ${on ? "on" : "off"}: ${to} answers what waits, once, and nobody else does`, async () => {
            await debounce(on);
            const c = await w.conversation(holder, { status });
            says(c);
            // Chatwoot tells us of its own change before our call is over.
            w.cw.onAssign(() => w.deliver(c, "conversation_updated", ["A"]));
            expect(
              await person(
                c,
                to,
                status === "resolved" ? "closed:" : undefined,
              ),
            ).toEqual(NOW);
            await w.settle();
            expect(w.answers(c.number)).toEqual([to]);
            expect(w.cw.at(c.number)).toMatchObject({
              status: "pending",
              assigneeType: "AgentBot",
              assigneeId: BOT.A,
            });
            expect(await requests()).toBe(0);
            await w.write(c, "E o prazo?");
            await w.settle();
            expect(w.answers(c.number)).toEqual([to, to]);
          });

    test("the token of the inbox's own agent cannot be read: the chosen one answers all the same", async () => {
      await breaksTokenOf("A");
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      expect(await person(c, "B")).toEqual(NOW);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    test("a person answered last: nothing is answered until the customer writes", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.say(c.number, {
        content: "Custa 10",
        message_type: 1,
        sender: { id: 5, type: "user" },
      });
      expect(await person(c, "B")).toEqual(NEXT);
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
    });

    for (const [name, breaks] of Object.entries({
      off: () => set("A", { enabled: false }),
      watching: () => set("A", { mode: "monitoring" }),
      "outside its schedule": () => closesHoursOf("A"),
    }))
      test(`the inbox's agent is ${name}: only the chosen one has to be able to answer`, async () => {
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        await breaks();
        expect(await person(c, "B")).toEqual(NOW);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

    test("a message whose reply was claimed and never went out is answered", async () => {
      const c = await w.conversation();
      w.onSend(async () => {
        throw new Error("the process is going down");
      });
      await w.write(c, "Qual o preço?");
      await w.settle();
      w.onSend(null);
      expect(w.answers(c.number)).toEqual([]);
      await w.move(c, { status: "open", holder: PERSON });
      expect(await person(c, "B")).toEqual(NOW);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    for (const on of [true, false])
      test(`a message that arrives between the request and the conversation being back, debounce ${on ? "on" : "off"}: one answer`, async () => {
        await debounce(on);
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        w.cw.onBeforeWrite(() => {
          w.cw.onBeforeWrite(null);
          says(c, "Alguém aí?");
        });
        expect(await person(c, "B")).toEqual(NOW);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

    for (const on of [true, false])
      test(`a message the chosen agent is already answering as the request ends, debounce ${on ? "on" : "off"}: one answer`, async () => {
        await debounce(on);
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        // The webhook makes the agent the one that answers, and the customer writes, before the rest is done.
        w.cw.onAssign(async () => {
          w.cw.onAssign(null);
          await w.deliver(c, "conversation_updated", ["A"]);
          await w.write(c, "Alguém aí?");
          await w.settle1();
        });
        expect((await person(c, "B")).outcome).toBe("handed-over");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

    test("the same, with the message left owed while its model runs: one answer", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      let asked: ReturnType<typeof person> | null = null;
      w.duringModel(async () => {
        w.duringModel(null);
        await asked;
      });
      const back = Promise.withResolvers<void>();
      w.cw.onAssign(async () => {
        w.cw.onAssign(null);
        await w.deliver(c, "conversation_updated", ["A"]);
        await w.write(c, "Alguém aí?");
        back.resolve();
      });
      asked = person(c, "B");
      await back.promise;
      await w.settle();
      await asked;
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });
  });

  describe("a person takes it meanwhile, and keeps it", () => {
    const team = async () => {
      const c = await w.conversation(NOBODY, { status: "open" });
      says(c);
      return c;
    };
    const takes = (c: { number: number }) =>
      w.cw.move(c.number, {
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
      });
    const kept = async (c: { id: bigint; number: number }) => {
      await w.deliver(c, "conversation_updated", ["A"]);
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number)).toMatchObject({
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
      });
      expect((await w.row(c.id)).handoverMessages).toSatisfy(
        (rows: Array<{ state: string }>) =>
          rows.every((r) => r.state === "SETTLED"),
      );
      expect(await requests()).toBe(0);
    };
    test("as Chatwoot answers the write", async () => {
      const c = await team();
      w.cw.onAssign(async () => takes(c));
      expect(await person(c, "B")).toEqual({
        outcome: "taken-over",
        answersNow: false,
      });
      await kept(c);
    });
    test("with the agent already the one that answers", async () => {
      const c = await team();
      w.cw.onAssign(async () => {
        await w.deliver(c, "conversation_updated", ["A"]);
        takes(c);
      });
      expect((await person(c, "B")).outcome).toBe("taken-over");
      await kept(c);
    });
    const holderOf = async (c: { id: bigint }) =>
      (
        await getHandoverOptions(
          w.ctx,
          c.id,
          { makeClient: w.makeClient as never },
          appDb,
        )
      ).holder;
    const opened = (c: { number: number }) =>
      w.cw.move(c.number, {
        status: "open",
        assigneeType: null,
        assigneeId: null,
      });

    for (const [who, before, seen] of [
      ["the agent", { status: "pending", holder: NOBODY }, "agent"],
      ["nobody in the team", { status: "open", holder: NOBODY }, "team:"],
      [
        "a colleague",
        { status: "open", holder: PERSON },
        `team:${Number(PERSON.id)}`,
      ],
    ] as const)
      test(`before it was asked for, when the list said ${who} had it`, async () => {
        const c = await w.conversation(before.holder, {
          status: before.status,
        });
        says(c);
        const holder = await holderOf(c);
        expect(holder).toBe(seen);
        takes(c);
        expect((await person(c, "B", holder)).outcome).toBe("taken-over");
        expect(await requests()).toBe(0);
        await kept(c);
      });

    test("the same, opened by somebody not assigned to it", async () => {
      const c = await w.conversation();
      says(c);
      const holder = await holderOf(c);
      opened(c);
      expect((await person(c, "B", holder)).outcome).toBe("taken-over");
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("open");
    });

    test("who the list named still has it, or let it go: the handover is made", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      expect(await person(c, "B", await holderOf(c))).toEqual(NOW);
      const free = await w.conversation(PERSON, { status: "open" });
      says(free);
      const holder = await holderOf(free);
      opened(free);
      expect(await person(free, "B", holder)).toEqual(NOW);
    });

    for (const [status, ends] of [
      ["open", "taken-over"],
      ["resolved", "errors.handoverClosed"],
    ] as const)
      test(`while its messages were being read, ${status} by somebody not assigned to it`, async () => {
        const c = await w.conversation();
        says(c);
        w.duringReading(async () => {
          w.duringReading(null);
          opened(c);
          w.cw.move(c.number, { status });
          await w.deliver(c, "conversation_updated", ["A"]);
        });
        const said = await person(c, "B").then(
          (d) => d.outcome as string,
          (e) => e.translationKey as string,
        );
        expect(said).toBe(ends);
        await w.settle();
        expect(w.cw.at(c.number).status).toBe(status);
        expect(w.answers(c.number)).toEqual([]);
      });

    test("while the agent had it, and its messages were being read", async () => {
      const c = await w.conversation();
      says(c);
      w.duringReading(async () => {
        w.duringReading(null);
        takes(c);
        await w.deliver(c, "conversation_updated", ["A"]);
      });
      expect(await person(c, "B")).toEqual({
        outcome: "taken-over",
        answersNow: false,
      });
      await kept(c);
    });
    for (const conditional of [true, false])
      for (const read of [2, 3, 4])
        test(`before Chatwoot is told, as read ${read} is made, ${conditional ? "a Chatwoot that checks the holder as it writes" : "one that does not"}`, async () => {
          const c = await team();
          w.cw.conditionalTransfer(conditional);
          let reads = 0;
          w.cw.onRead(async () => {
            reads += 1;
            if (reads === read) takes(c);
          });
          const done = await person(c, "B");
          w.cw.onRead(null);
          w.cw.conditionalTransfer(true);
          expect(reads).toBeGreaterThanOrEqual(read);
          expect(done.outcome).toBe("taken-over");
          await kept(c);
        });
    test("as the write reaches a Chatwoot that checks the holder", async () => {
      const c = await team();
      w.cw.onBeforeWrite(() => {
        w.cw.onBeforeWrite(null);
        takes(c);
      });
      expect((await person(c, "B")).outcome).toBe("taken-over");
      await kept(c);
    });
    test("after it is done, and before the agent answers", async () => {
      const c = await team();
      expect(await person(c, "B")).toEqual(NOW);
      takes(c);
      await kept(c);
    });
  });

  describe("one the team had is closed meanwhile, and stays closed", () => {
    const CLOSED = { translationKey: "errors.handoverClosed" };
    const holderOf = async (c: { id: bigint }) =>
      (
        await getHandoverOptions(
          w.ctx,
          c.id,
          { makeClient: w.makeClient as never },
          appDb,
        )
      ).holder;
    const closes = (c: { number: number }) =>
      w.cw.move(c.number, { status: "resolved" });
    const stays = async (c: { id: bigint; number: number }) => {
      await w.deliver(c, "conversation_updated", ["A"]);
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("resolved");
      expect(await requests()).toBe(0);
    };

    for (const [who, holder] of [
      ["a colleague", PERSON],
      ["nobody", NOBODY],
    ] as const)
      test(`after the list said ${who} had it: refused, and the list read again lets it be handed over`, async () => {
        const c = await w.conversation(holder, { status: "open" });
        says(c);
        const seen = await holderOf(c);
        closes(c);
        await expect(person(c, "B", seen)).rejects.toMatchObject(CLOSED);
        await stays(c);
        const again = await holderOf(c);
        expect(again).toBe(`closed:${holder.id ?? ""}` as SeenHolder);
        expect(await person(c, "B", again)).toEqual(NOW);
      });

    test("one closed by the time it is asked for, by a caller that does not say what it saw", async () => {
      const c = await w.conversation(PERSON, { status: "resolved" });
      says(c);
      await expect(person(c, "B")).rejects.toMatchObject(CLOSED);
      await stays(c);
    });

    test("closed when it was listed, opened since and closed again: refused", async () => {
      const c = await w.conversation(NOBODY, { status: "resolved" });
      says(c);
      const seen = await holderOf(c);
      w.cw.move(c.number, { status: "open" });
      let reads = 0;
      w.cw.onRead(async () => {
        reads += 1;
        if (reads === 2) closes(c);
      });
      await expect(person(c, "B", seen)).rejects.toMatchObject(CLOSED);
      w.cw.onRead(null);
      await stays(c);
    });

    for (const said of [true, false])
      for (const conditional of [true, false])
        for (const read of [2, 3, 4])
          test(`as read ${read} is made, ${said ? "with" : "without"} who was seen, ${conditional ? "a Chatwoot that checks as it writes" : "one that does not"}`, async () => {
            const c = await w.conversation(PERSON, { status: "open" });
            says(c);
            const seen = said ? await holderOf(c) : undefined;
            w.cw.conditionalTransfer(conditional);
            let reads = 0;
            w.cw.onRead(async () => {
              reads += 1;
              if (reads === read) closes(c);
            });
            const done = person(c, "B", seen);
            await expect(done).rejects.toMatchObject(CLOSED);
            w.cw.onRead(null);
            w.cw.conditionalTransfer(true);
            await stays(c);
          });

    test("as the write reaches a Chatwoot that checks the status", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onBeforeWrite(() => {
        w.cw.onBeforeWrite(null);
        closes(c);
      });
      await expect(person(c, "B")).rejects.toMatchObject(CLOSED);
      await stays(c);
    });
  });

  describe("its job finishes it before whoever asked", () => {
    const jobRuns = async () => {
      const row = await suDb.schedulerJob.findFirstOrThrow({
        where: { tenantId: w.tenantId, kind: "HANDOVER_REQUEST" },
      });
      await handoverRequestHandler(row as unknown as ClaimedJob, appDb, {
        makeClient: w.makeClient as never,
      });
    };
    const before = (run: () => Promise<void>) =>
      w.cw.onAssign(async () => {
        w.cw.onAssign(null);
        await run();
      });

    for (const waits of [true, false])
      test(`made, with ${waits ? "a message" : "nothing"} waiting: whoever asked is told so`, async () => {
        const c = await w.conversation(PERSON, { status: "open" });
        if (waits) says(c);
        before(jobRuns);
        expect(await person(c, "B")).toEqual(waits ? NOW : NEXT);
        await w.settle();
        expect(w.answers(c.number)).toEqual(waits ? ["B"] : []);
      });

    test("the agent was switched off meanwhile: whoever asked is not told it was made", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      before(async () => {
        await set("B", { enabled: false });
        await jobRuns();
      });
      await expect(person(c, "B")).rejects.toMatchObject({ statusCode: 409 });
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("open");
    });
  });

  describe("the process that asked dies, and the job finishes", () => {
    const waiting = async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      return c;
    };
    const dies = () => {
      throw new Error("the process is gone");
    };
    const attended = async (c: { id: bigint; number: number }) => {
      await w.settle();
      const answers = w.answers(c.number);
      const withTeam = w.cw.at(c.number).status === "open";
      expect(answers).toEqual(withTeam ? [] : ["B"]);
      expect(await requests()).toBe(0);
      return withTeam ? "team" : "B";
    };

    test("after asking, before Chatwoot is told: the team still has it", async () => {
      const c = await waiting();
      w.cw.onBeforeWrite(dies);
      expect((await person(c, "B")).outcome).toBe("in-progress");
      w.cw.onBeforeWrite(null);
      expect(await handoverOf(c)).toBeNull();
      expect(await attended(c)).toBe("team");
      // What the customer writes next is the team's, and nobody owes the chosen agent anything.
      expect((await w.row(c.id)).handoverMessages).toEqual([]);
    });

    for (const told of [true, false])
      test(`after Chatwoot brought it back, ${told ? "the webhook told us" : "with the webhook lost"}: the agent answers`, async () => {
        const c = await waiting();
        w.cw.onAssign(async () => {
          w.breakReads(c.number, true);
          w.cw.failing.add(c.number);
          if (told) await w.deliver(c, "conversation_updated", ["A"]);
        });
        expect((await person(c, "B")).outcome).toBe("in-progress");
        w.breakReads(c.number, false);
        w.cw.failing.delete(c.number);
        expect(await attended(c)).toBe("B");
      });

    test("the job looks while Chatwoot is still bringing it back: it waits, and the agent answers", async () => {
      const c = await waiting();
      w.cw.onBeforeWrite(dies);
      expect((await person(c, "B")).outcome).toBe("in-progress");
      w.cw.onBeforeWrite(null);
      await w.settle1();
      expect(await requests()).toBe(1);
      w.cw.move(c.number, {
        status: "pending",
        assigneeType: "AgentBot",
        assigneeId: botOf("A").id,
      });
      await w.deliver(c, "conversation_updated", ["A"]);
      expect(await attended(c)).toBe("B");
    });

    test("the same, and the customer writes before the job looks: one answer", async () => {
      const c = await waiting();
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        await w.deliver(c, "conversation_updated", ["A"]);
      });
      await person(c, "B");
      w.cw.failing.delete(c.number);
      await w.write(c, "Alguém aí?");
      expect(await attended(c)).toBe("B");
    });

    test("a process down past the time the request stands, with the conversation back: the team gets it", async () => {
      const c = await waiting();
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        await suDb.handoverRequest.updateMany({
          where: { tenantId: w.tenantId },
          data: { expiresAt: new Date(Date.now() - 1) },
        });
      });
      await person(c, "B");
      w.cw.failing.delete(c.number);
      expect(await attended(c)).toBe("team");
    });

    test("the same, with the agent already the one that answers: it does", async () => {
      const c = await waiting();
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        await w.deliver(c, "conversation_updated", ["A"]);
      });
      await person(c, "B");
      w.cw.failing.delete(c.number);
      await suDb.handoverRequest.updateMany({
        where: { tenantId: w.tenantId },
        data: { expiresAt: new Date(Date.now() - 1) },
      });
      expect(await attended(c)).toBe("B");
    });

    for (const [what, late] of [
      ["the agent was switched off meanwhile", false],
      ["the time it stands is over", true],
    ] as const)
      test(`${what}, and our own side fails as the team is given it: the job tries again`, async () => {
        const c = await waiting();
        w.cw.onAssign(async () => {
          w.cw.failing.add(c.number);
          throw new Error("the process is gone");
        });
        expect((await person(c, "B")).outcome).toBe("in-progress");
        w.cw.onAssign(null);
        w.cw.failing.delete(c.number);
        if (late)
          await suDb.handoverRequest.updateMany({
            where: { tenantId: w.tenantId },
            data: { expiresAt: new Date(Date.now() - 1) },
          });
        else await set("B", { enabled: false });
        let failed = 0;
        w.cw.onBeforeWrite(() => {
          failed += 1;
          if (failed === 1) throw new SsrfError("no address", true);
        });
        expect(await attended(c)).toBe("team");
        expect(failed).toBeGreaterThan(1);
      });

    test("meanwhile nobody else can ask, and it is not shown as done", async () => {
      const c = await waiting();
      w.cw.onBeforeWrite(dies);
      await person(c, "B");
      w.cw.onBeforeWrite(null);
      await expect(person(c, "C")).rejects.toMatchObject({
        translationKey: "errors.handoverInProgress",
      });
      expect(
        await getHandoverOptions(
          w.ctx,
          c.id,
          { makeClient: w.makeClient as never },
          appDb,
        ),
      ).toMatchObject({ blocked: "in-progress", withTeam: true });
    });
  });

  describe("the chosen agent stops being able to", () => {
    test("before Chatwoot is told: refused, and the team still has it", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      let reads = 0;
      w.cw.onRead(async () => {
        reads += 1;
        if (reads === 2) await set("B", { enabled: false });
      });
      await expect(person(c, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverAgentOff",
      });
      await w.settle();
      expect(w.cw.at(c.number)).toMatchObject({
        status: "open",
        assigneeType: "User",
      });
      expect(w.answers(c.number)).toEqual([]);
      expect(await requests()).toBe(0);
    });

    test("as Chatwoot answers: the team has it again, and the person is told why", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        await set("B", { enabled: false });
      });
      await expect(person(c, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverAgentOff",
      });
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
      expect(w.answers(c.number)).toEqual([]);
      expect(await requests()).toBe(0);
    });

    test("with the conversation already its own: the inbox's agent answers", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        await w.deliver(c, "conversation_updated", ["A"]);
        await set("B", { enabled: false });
      });
      await expect(person(c, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverAgentOff",
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
    });
  });

  test("the request runs out before Chatwoot is told: nothing is written there", async () => {
    const c = await w.conversation(PERSON, { status: "open" });
    says(c);
    let reads = 0;
    w.cw.onRead(async () => {
      reads += 1;
      if (reads === 3)
        await suDb.handoverRequest.updateMany({
          where: { tenantId: w.tenantId },
          data: { expiresAt: new Date(Date.now() - 1) },
        });
    });
    await expect(person(c, "B")).rejects.toMatchObject({
      translationKey: "errors.handoverNotHeld",
    });
    w.cw.onRead(null);
    await w.settle();
    expect(w.cw.at(c.number)).toMatchObject({
      status: "open",
      assigneeType: "User",
    });
    expect(w.answers(c.number)).toEqual([]);
    expect(await requests()).toBe(0);
  });

  test("refused with the agent already the one that answers: what the customer waits for is left to it", async () => {
    const c = await w.conversation(NOBODY, { status: "open" });
    says(c);
    let reads = 0;
    w.cw.onRead(async () => {
      reads += 1;
      if (reads !== 2) return;
      w.cw.move(c.number, { status: "pending" });
      await w.deliver(c, "conversation_updated", ["A"]);
      await closesHoursOf("B");
    });
    expect((await person(c, "B")).outcome).toBe("handed-over");
    w.cw.onRead(null);
    expect((await w.row(c.id)).handoverMessages).toHaveLength(1);
    expect(await requests()).toBe(0);
  });

  describe("the chosen agent is deleted meanwhile", () => {
    const deleted = () => suDb.agent.delete({ where: { id: w.agent.B } });
    const withTeam = async (c: { id: bigint; number: number }) => {
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
      expect(w.answers(c.number)).toEqual([]);
      expect(await requests()).toBe(0);
      const { trail } = await getConversationDetail(w.ctx, c.id, appDb);
      expect(
        trail.filter((t) => t.kind === "handover").map((t) => t.handover),
      ).toMatchObject([
        { result: "agent_unable", to: { id: null, name: "Agente B" } },
      ]);
    };
    test("as Chatwoot answers: the team has it again, and the person is told", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        await deleted();
      });
      await expect(person(c, "B")).rejects.toMatchObject({
        translationKey: "errors.handoverNoAgent",
      });
      await withTeam(c);
    });
    test("after the process that asked died: its job gives the conversation back to the team", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        throw new Error("the process is gone");
      });
      expect((await person(c, "B")).outcome).toBe("in-progress");
      w.cw.failing.delete(c.number);
      expect(await handoverOf(c)).toBeNull();
      await deleted();
      await withTeam(c);
    });
    test("the same, with the conversation already its own: the inbox's agent answers", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        await w.deliver(c, "conversation_updated", ["A"]);
      });
      expect((await person(c, "B")).outcome).toBe("in-progress");
      w.cw.failing.delete(c.number);
      await deleted();
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(await requests()).toBe(0);
    });
  });

  describe("what is written of it", () => {
    const lines = async (c: {
      id: bigint;
    }): Promise<Array<Record<string, unknown>>> =>
      (
        await flowLogRows(suDb, {
          where: { conversationId: c.id, stage: "handover" },
          orderBy: { id: "asc" },
        })
      ).map((l) => ({
        level: l.level,
        status: l.status,
        ...(l.detail as object),
      }));
    const audits = () =>
      suDb.auditLog.count({
        where: { tenantId: w.tenantId, action: "conversation.handover" },
      });
    const detail = (c: { id: bigint }) =>
      getConversationDetail(w.ctx, c.id, appDb);
    const named = (who: Who) => ({
      id: String(w.agent[who]),
      name: `Agente ${who}`,
    });
    beforeEach(async () => {
      await clearFlowLog(suDb, { tenantId: w.tenantId });
      await suDb.auditLog.deleteMany({ where: { tenantId: w.tenantId } });
    });

    test("one made: both agents, who asked, and it is on the page", async () => {
      const c = await w.conversation();
      await w.write(c, "oi");
      expect((await detail(c)).handover).toBeNull();
      await person(c, "B");
      const made = {
        result: "handed_over",
        from: named("A"),
        to: named("B"),
        answersNow: true,
      };
      expect(await lines(c)).toEqual([
        {
          ...made,
          level: "info",
          status: "ok",
          origin: "person",
          requestedByUserId: String(ana),
          requestedVia: "user",
        },
      ]);
      expect(await audits()).toBe(1);
      const page = await detail(c);
      expect(page.agentName).toBe("Agente B");
      expect(page.handover).toEqual({
        since: expect.any(String),
        requestedBy: "Ana",
        requestedByApiKey: false,
        inboxAgent: named("A"),
      });
      expect(page.handoverInProgress).toBeNull();
      expect(page.trail.filter((e) => e.kind === "handover")).toMatchObject([
        { handover: { ...made, requestedBy: "Ana" } },
      ]);
      await person(c, "A");
      expect((await detail(c)).handover).toBeNull();
      expect(await lines(c)).toHaveLength(2);
    });

    test("one from the team, finished by the job: one line, and not on the page before", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onAssign(async () => {
        w.cw.failing.add(c.number);
        await w.deliver(c, "conversation_updated", ["A"]);
      });
      await person(c, "B");
      expect(await lines(c)).toEqual([]);
      expect(await detail(c)).toMatchObject({
        handover: null,
        handoverInProgress: { agent: named("B") },
        trail: [],
      });
      w.cw.failing.delete(c.number);
      await w.settle();
      expect(await lines(c)).toMatchObject([
        { result: "handed_over", from: null, to: named("B"), status: "ok" },
      ]);
      expect(await audits()).toBe(1);
      expect(await detail(c)).toMatchObject({
        handover: { inboxAgent: named("A") },
        handoverInProgress: null,
      });
    });

    test("one that was not made: how it ended, and no audit row", async () => {
      const ends = async (
        how: (c: { id: bigint; number: number }) => Promise<unknown>,
      ) => {
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        w.cw.onAssign(async () => {
          await how(c);
        });
        await person(c, "B").catch(() => null);
        w.cw.onAssign(null);
        const all = await lines(c);
        expect(all).toHaveLength(1);
        return all[0];
      };
      expect(
        await ends(async (c) =>
          w.cw.move(c.number, {
            status: "open",
            assigneeType: "User",
            assigneeId: 9,
          }),
        ),
      ).toMatchObject({ result: "taken_over", status: "skipped" });
      expect(
        await ends(async () => set("B", { enabled: false })),
      ).toMatchObject({ result: "agent_unable", status: "error" });
      await set("B", { enabled: true });
      expect(await audits()).toBe(0);
    });

    describe("its job does not try for ever", () => {
      const HOUR = 3_600_000;
      const left = async () => {
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        w.cw.onAssign(async () => {
          w.cw.failing.add(c.number);
          throw new Error("the process is gone");
        });
        await person(c, "B");
        w.cw.onAssign(null);
        const row = await suDb.schedulerJob.findFirstOrThrow({
          where: { tenantId: w.tenantId, kind: "HANDOVER_REQUEST" },
        });
        const run = (after: number) =>
          handoverRequestHandler(
            row as unknown as ClaimedJob,
            appDb,
            { makeClient: w.makeClient as never },
            () => new Date(Date.now() + after),
          );
        return { c, run };
      };

      test("Chatwoot out: tried for six hours, then given up, and the conversation says so", async () => {
        const { c, run } = await left();
        await expect(run(5 * HOUR)).rejects.toThrow("chatwoot is down");
        expect(await requests()).toBe(1);
        expect(await lines(c)).toEqual([]);
        expect(await run(6.1 * HOUR)).toEqual({ outcome: "done" });
        expect(await requests()).toBe(0);
        expect(await lines(c)).toMatchObject([
          { result: "given_up", status: "error", level: "error" },
        ]);
        expect(await run(7 * HOUR)).toEqual({ outcome: "done" });
        expect(await lines(c)).toHaveLength(1);
      });

      test("the account's own client cannot be made: the same end", async () => {
        const { c } = await left();
        const row = await suDb.schedulerJob.findFirstOrThrow({
          where: { tenantId: w.tenantId, kind: "HANDOVER_REQUEST" },
        });
        const run = (after: number) =>
          handoverRequestHandler(
            row as unknown as ClaimedJob,
            appDb,
            {
              makeClient: async () => {
                throw new SsrfError("no address", true);
              },
            },
            () => new Date(Date.now() + after),
          );
        await expect(run(HOUR)).rejects.toThrow();
        expect(await run(6.1 * HOUR)).toEqual({ outcome: "done" });
        expect(await lines(c)).toMatchObject([{ result: "given_up" }]);
      });

      test("the conversation was deleted in Chatwoot: over at once", async () => {
        const { c, run } = await left();
        w.cw.failing.delete(c.number);
        w.cw.gone.add(c.number);
        expect(await run(0)).toEqual({ outcome: "done" });
        expect(await requests()).toBe(0);
        expect(await lines(c)).toMatchObject([{ result: "not_made" }]);
      });

      test("its inbox was deleted: over with the request's time", async () => {
        const { c, run } = await left();
        w.cw.failing.delete(c.number);
        await suDb.conversation.update({
          where: { id: c.id },
          data: { inboxId: null },
        });
        expect(await run(0)).toMatchObject({ outcome: "reschedule" });
        expect(await run(HOUR)).toEqual({ outcome: "done" });
        expect(await requests()).toBe(0);
        expect(await lines(c)).toMatchObject([{ result: "not_made" }]);
      });
    });

    test("one Chatwoot never brought back: nobody took it", async () => {
      const c = await w.conversation(PERSON, { status: "open" });
      says(c);
      w.cw.onBeforeWrite(() => {
        throw new Error("the process is gone");
      });
      await person(c, "B");
      w.cw.onBeforeWrite(null);
      await w.settle();
      expect(await requests()).toBe(0);
      expect(await lines(c)).toMatchObject([{ result: "not_made" }]);
    });

    for (const [how, result] of [
      ["another vendor's bot took it", "taken_over"],
      ["its inbox was left with no agent", "agent_unable"],
    ] as const)
      test(`the agent had it, the process died and ${how}: it ends all the same`, async () => {
        const c = await w.conversation(PERSON, { status: "open" });
        says(c);
        w.cw.onAssign(async () => {
          w.cw.failing.add(c.number);
          await w.deliver(c, "conversation_updated", ["A"]);
        });
        await person(c, "B");
        w.cw.failing.delete(c.number);
        if (result === "taken_over") {
          w.cw.move(c.number, { assigneeType: "AgentBot", assigneeId: 4242 });
        } else
          await suDb.inbox.updateMany({
            where: { tenantId: w.tenantId, chatwootInboxId: INBOX.X },
            data: { agentId: null },
          });
        await w.settle();
        expect(await requests()).toBe(0);
        expect(await lines(c)).toMatchObject([{ result }]);
        expect((await detail(c)).handoverInProgress).toBeNull();
      });

    test("refused at once: nothing", async () => {
      const c = await w.conversation();
      await expect(person(c, "A")).rejects.toThrow();
      expect(await lines(c)).toEqual([]);
    });
  });

  describe("what the list says", () => {
    const options = (c: { id: bigint }) =>
      getHandoverOptions(
        w.ctx,
        c.id,
        { makeClient: w.makeClient as never },
        appDb,
      );
    test("each agent with its reason, and who has the conversation", async () => {
      const c = await w.conversation();
      await set("C", { enabled: false });
      expect(await options(c)).toEqual({
        blocked: null,
        withTeam: false,
        holder: "agent",
        first: "waits-for-next",
        agents: [
          {
            id: String(w.agent.A),
            name: "Agente A",
            ofInbox: true,
            reason: "same-agent",
          },
          {
            id: String(w.agent.B),
            name: "Agente B",
            ofInbox: false,
            reason: null,
          },
          {
            id: String(w.agent.C),
            name: "Agente C",
            ofInbox: false,
            reason: "off",
          },
        ],
      });
      await w.move(c, { status: "open", holder: PERSON });
      expect(await options(c)).toMatchObject({
        withTeam: true,
        agents: [{ reason: null }, { reason: null }, { reason: "off" }],
      });
    });

    test("an agent that cannot be asked about says so, and the others are listed all the same", async () => {
      await breaksTokenOf("B");
      await breaksHoursOf("C");
      const c = await w.conversation();
      const reasons = async (base: PrismaClient = appDb) =>
        (
          await getHandoverOptions(
            w.ctx,
            c.id,
            { makeClient: w.makeClient as never },
            base,
          )
        ).agents.map((a) => a.reason);
      expect(await reasons()).toEqual([
        "same-agent",
        "bot-unreadable",
        "not-checked",
      ]);
      await suDb.businessHours.deleteMany({ where: { tenantId: w.tenantId } });
      expect(await reasons()).toEqual(["same-agent", "bot-unreadable", null]);
      // A query of its own that fails.
      const failing = appDb.$extends({
        query: {
          chatwootAgentBot: {
            async $allOperations({ args, query }) {
              const asked = JSON.stringify(args, (_, v) =>
                typeof v === "bigint" ? String(v) : v,
              );
              if (asked.includes(`"${w.agent.C}"`))
                throw new Prisma.PrismaClientUnknownRequestError("gone", {
                  clientVersion: "x",
                });
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      expect(await reasons(failing)).toEqual([
        "same-agent",
        "bot-unreadable",
        "not-checked",
      ]);
    });

    test("who has it is who Chatwoot says, before its webhook reaches us", async () => {
      const c = await w.conversation();
      w.cw.move(c.number, {
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
      });
      expect(await options(c)).toMatchObject({
        withTeam: true,
        holder: "team:9",
      });
      expect((await w.row(c.id)).status).toBe("pending");
      w.cw.failing.add(c.number);
      expect(await options(c)).toMatchObject({ holder: "agent" });
    });

    test("what happens first: now, next, or a reply is on its way", async () => {
      const c = await w.conversation();
      expect((await options(c)).first).toBe("waits-for-next");
      await w.write(c, "oi");
      expect((await options(c)).first).toBe("answers-now");
      let meanwhile: string | null = null;
      w.onSend(async () => {
        meanwhile = (await options(c)).first;
      });
      await w.settle();
      expect(meanwhile as string | null).toBe("being-answered");
      w.onSend(null);
      expect((await options(c)).first).toBe("waits-for-next");
      w.breakReads(c.number, true);
      expect((await options(c)).first).toBe("unknown");
    });
  });

  describe("over MCP", () => {
    const token = (scopes: string[]) =>
      ({
        userId: ana,
        tenantId: w.tenantId,
        clientId: "c",
        jti: "j",
        role: "TENANT_ADMIN",
        scopes,
      }) as VerifiedToken;
    const deps = () => ({ base: appDb, makeClient: w.makeClient as never });
    const call = (
      c: { id: bigint },
      agent: bigint,
      dry_run?: boolean,
      scopes = ["mcp:read", "mcp:write"],
      holder?: string,
    ) =>
      conversationHandover(
        token(scopes),
        {
          conversation_id: String(c.id),
          agent_id: String(agent),
          dry_run,
          holder,
        },
        deps(),
      );

    test("the preview says who has it, and a person who took it since then keeps it", async () => {
      const c = await w.conversation();
      const preview = await call(c, w.agent.B);
      expect(preview).toMatchObject({ data: { holder: "agent" } });
      w.cw.move(c.number, {
        status: "open",
        assigneeType: "User",
        assigneeId: 9,
      });
      expect(await call(c, w.agent.B, false, undefined, "agent")).toMatchObject(
        { ok: true, data: { outcome: "taken-over" } },
      );
      expect(w.cw.at(c.number).status).toBe("open");
    });

    // Each: how it is when the preview is asked for, and what is said of who had it.
    for (const [name, now, holder, both] of [
      [
        "closed, and nobody said so",
        { status: "resolved", assigneeType: null, assigneeId: null },
        undefined,
        'Send holder "closed:"',
      ],
      [
        "closed since",
        { status: "resolved", assigneeType: "User", assigneeId: 9 },
        "team:9",
        'Send holder "closed:9"',
      ],
      [
        "a person took it since",
        { status: "open", assigneeType: "User", assigneeId: 9 },
        "agent",
        "taken-over",
      ],
      [
        "another person took it since",
        { status: "open", assigneeType: "User", assigneeId: 9 },
        "team:8",
        "taken-over",
      ],
      [
        "opened since, with nobody on it",
        { status: "open", assigneeType: null, assigneeId: null },
        "agent",
        "taken-over",
      ],
      [
        "closed, as it was said",
        { status: "resolved", assigneeType: null, assigneeId: null },
        "closed:",
        null,
      ],
      [
        "with the same person",
        { status: "open", assigneeType: "User", assigneeId: 9 },
        "team:9",
        null,
      ],
    ] as const)
      test(`the preview answers what the call for real does: ${name}`, async () => {
        const c = await w.conversation();
        w.cw.move(c.number, now);
        for (const dry of [true, false]) {
          const said = await call(c, w.agent.B, dry, undefined, holder);
          if (both === null)
            expect(said).toMatchObject({
              ok: true,
              data: dry ? { dryRun: true } : { outcome: "handed-over" },
            });
          else if (both === "taken-over")
            expect(said).toMatchObject({ ok: true, data: { outcome: both } });
          else {
            expect(said.ok).toBe(false);
            expect(String((said as { error?: string }).error)).toContain(both);
          }
          if (dry) {
            expect((await w.row(c.id)).status).toBe("pending");
            expect(await requests()).toBe(0);
          }
        }
      });

    test("the preview changes nothing, and the same call for real hands it over", async () => {
      const c = await w.conversation();
      await w.write(c, "oi");
      expect(await call(c, w.agent.B)).toMatchObject({
        ok: true,
        data: {
          dryRun: true,
          agent: { name: "Agente B" },
          withTeam: false,
          first: "answers-now",
        },
      });
      expect(await handoverOf(c)).toBeNull();
      expect(await call(c, w.agent.B, false)).toMatchObject({
        ok: true,
        data: { applied: true, outcome: "handed-over", answersNow: true },
      });
      expect((await handoverOf(c))?.toAgentId).toBe(w.agent.B);
    });

    test("refused alike, previewed and for real", async () => {
      const c = await w.conversation();
      await set("B", { enabled: false });
      for (const [agent, why] of [
        [w.agent.A, "This agent already has the conversation."],
        [w.agent.B, "This agent is switched off."],
        [999_999_999n, "This agent does not exist."],
      ] as const)
        for (const dry of [true, false])
          expect(await call(c, agent, dry)).toMatchObject({
            ok: false,
            error: why,
          });
      expect(await handoverOf(c)).toBeNull();
    });

    test("who can only read sees the agents and hands nothing over", async () => {
      const c = await w.conversation();
      expect(
        await conversationHandoverOptions(
          token(["mcp:read"]),
          { conversation_id: String(c.id) },
          deps(),
        ),
      ).toMatchObject({ ok: true, data: { options: { blocked: null } } });
      expect(await call(c, w.agent.B, false, ["mcp:read"])).toMatchObject({
        ok: false,
      });
      expect(await handoverOf(c)).toBeNull();
    });
  });

  describe("at the same time, over and over", () => {
    const TIMES = 15;
    test("two people, to two agents: one of them has it, and the customer gets one answer", async () => {
      for (let i = 0; i < TIMES; i++) {
        const team = i % 2 === 0;
        const c = team
          ? await w.conversation(PERSON, { status: "open" })
          : await w.conversation();
        if (team) says(c);
        else await w.write(c, "oi");
        const done = await Promise.allSettled([person(c, "B"), person(c, "C")]);
        expect(done.some((d) => d.status === "fulfilled")).toBe(true);
        await w.settle();
        expect(w.answers(c.number)).toHaveLength(1);
        expect(
          await suDb.conversationHandover.count({
            where: { conversationId: c.id, endedAt: null },
          }),
        ).toBe(1);
      }
      expect(await requests()).toBe(0);
    }, 300_000);

    test("a person and the turn in progress: one answer, whoever sends it", async () => {
      for (let i = 0; i < TIMES; i++) {
        const c = await w.conversation();
        const at = i % 4;
        let asked: Promise<unknown> = Promise.resolve();
        const pass = async () => {
          asked = person(c, "B");
          if (i % 8 < 4) await asked;
        };
        if (at === 0) w.duringReading(once(pass));
        if (at === 1) w.duringModel(once(pass));
        if (at === 2) w.onSend(once(pass));
        await w.write(c, "oi");
        await w.settle();
        if (at === 3) await pass();
        await asked;
        await w.settle();
        w.duringReading(null);
        w.duringModel(null);
        w.onSend(null);
        expect({ at, i, answers: w.answers(c.number) }).toEqual({
          at,
          i,
          answers: [expect.any(String)],
        });
      }
    }, 300_000);

    test("a person taking it at any moment: the person has it or the agent answers, never both nor neither", async () => {
      for (let i = 0; i < TIMES; i++) {
        const c = await w.conversation(NOBODY, { status: "open" });
        says(c);
        const asked = person(c, "B");
        await Bun.sleep(i * 2);
        await w.move(c, { status: "open", holder: { type: "User", id: 9 } });
        await asked;
        await w.deliver(c, "conversation_updated", ["A"]);
        await w.settle();
        const taken = w.cw.at(c.number).assigneeType === "User";
        expect({ i, taken, answers: w.answers(c.number) }).toEqual({
          i,
          taken,
          answers: taken ? [] : ["B"],
        });
      }
    }, 300_000);
  });
});
