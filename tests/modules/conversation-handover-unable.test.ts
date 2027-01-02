import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { resolveGraphThreadId } from "@/graph/checkpointer";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import { TURN_POLL_MS } from "@/graph/thread-claim";
import { runScopedOn } from "@/lib/tenancy";
import {
  armHeldConversations,
  passCutTurnOn,
} from "@/modules/conversations/held";
import { dbProbeFailed } from "@/tests/db-gate";
import { until } from "@/tests/utils/poll";
import {
  botOf,
  handoverWorld,
  NOBODY,
  type Who,
} from "../utils/handover-world";

// A conversation handed to an agent that is on and cannot run: nothing on its row says so, so no trigger
// ends the handover, and the flush that finds out does.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
// The credentials cannot be read for now.
let vaultDown = false;
// The next read of one fails, alone.
let blip = false;
// The next read of whether a conversation went to another agent fails.
let lostRead = false;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    }).$extends({
      query: {
        conversation: {
          findUnique: async ({ args, query }) => {
            if (
              lostRead &&
              Object.keys(args.select ?? {})[0] === "handoverId"
            ) {
              lostRead = false;
              throw new Error("the database went away");
            }
            return query(args);
          },
        },
        vaultEntry: {
          findFirst: async ({ args, query }) => {
            if (vaultDown || blip) {
              blip = false;
              throw new Error("the database went away");
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

setDefaultTimeout(60_000);

describe.skipIf(!dbUp)("handed to an agent that cannot run", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `handover-unable-${process.pid}`,
    });
  });
  beforeEach(async () => {
    vaultDown = blip = lostRead = false;
    await w.reset();
  });
  afterAll(async () => {
    await w.end();
  });

  // Each agent with a credential of its own, and what takes it from it.
  const ownKey = async (who: Who) => {
    const key = await suDb.vaultEntry.create({
      data: {
        tenantId: w.tenantId,
        name: `${who}-${crypto.randomUUID()}`,
        secret: encryptJson("sk-own"),
      },
    });
    await suDb.agent.update({
      where: { id: w.agent[who] },
      data: {
        modelConfig: {
          provider: "openai",
          model: "gpt-4o-mini",
          credentialRef: `vault:${key.id}`,
        },
      },
    });
    return key.id;
  };
  const BREAKS: Record<string, (who: Who) => Promise<unknown>> = {
    "its credential deleted": async (who) => {
      await suDb.vaultEntry.delete({ where: { id: await ownKey(who) } });
    },
    "its credential still to be filled": async (who) =>
      suDb.vaultEntry.update({
        where: { id: await ownKey(who) },
        data: { status: "pending", secret: encryptJson({}) },
      }),
    "its credential unreadable": async (who) =>
      suDb.vaultEntry.update({
        where: { id: await ownKey(who) },
        data: { secret: "bm90IGEgc2VjcmV0" },
      }),
    "its credential of another kind": async (who) =>
      suDb.vaultEntry.update({
        where: { id: await ownKey(who) },
        data: { kind: "google_oauth", secret: encryptJson({ a: 1 }) },
      }),
    "no credential": async (who) =>
      suDb.agent.update({
        where: { id: w.agent[who] },
        data: { modelConfig: { provider: "openai", model: "gpt-4o-mini" } },
      }),
    "settings that name no model": async (who) =>
      suDb.agent.update({
        where: { id: w.agent[who] },
        data: { modelConfig: { provider: "nobody", model: 7 } },
      }),
    "no bot here": async (who) =>
      suDb.chatwootAgentBot.deleteMany({ where: { agentId: w.agent[who] } }),
  };
  const deleted = BREAKS["its credential deleted"] as (
    who: Who,
  ) => Promise<unknown>;

  // A read a message, handed the conversation over in that turn and said nothing.
  async function owedToB(holder = NOBODY) {
    const c = await w.conversation(holder);
    w.duringModel(async (who) => {
      if (who !== "A") return;
      w.duringModel(null);
      const m1 = Number(w.page(c.number).at(-1)?.id);
      expect(await w.handOver(c, "A", "B", [m1])).toMatchObject({
        ok: true,
        owed: [m1],
      });
    });
    w.says(w.silence("A"));
    await w.write(c, "Qual o preço do plano anual?");
    await w.settle1();
    w.says(null);
    return c;
  }
  const last = (c: { id: bigint }) =>
    suDb.conversationHandover.findFirst({
      where: { conversationId: c.id },
      orderBy: { id: "desc" },
    });
  const answeredByTeam = (c: { number: number }) => {
    expect(w.cw.at(c.number).status).toBe("open");
    expect(w.answers(c.number)).toEqual([]);
  };

  for (const [name, breaks] of Object.entries(BREAKS)) {
    describe(name, () => {
      test("before the handover: it is refused, and A answers", async () => {
        await breaks("B");
        const c = await w.conversation();
        let refused: unknown = null;
        w.duringModel(async (who) => {
          if (who !== "A") return;
          w.duringModel(null);
          const m1 = Number(w.page(c.number).at(-1)?.id);
          refused = await w.handOver(c, "A", "B", [m1]);
        });
        await w.write(c, "oi");
        await w.settle();
        expect(refused).toEqual({
          ok: false,
          reason: name === "no bot here" ? "no-bot" : "cannot-run",
        });
        expect(w.answers(c.number)).toEqual(["A"]);
      });

      for (const holder of [NOBODY, botOf("A"), botOf("B")])
        test(`between the handover and the flush, held by ${holder.id ?? "nobody"}: A answers once`, async () => {
          const c = await owedToB(holder);
          await breaks("B");
          await w.settle();
          expect(w.answers(c.number)).toEqual(["A"]);
          expect(w.cw.at(c.number).status).toBe("pending");
          expect((await last(c))?.endReason).toBe("AGENT_CANNOT_RUN");
          await w.write(c, "obrigado");
          await w.settle();
          expect(w.answers(c.number)).toEqual(["A", "A"]);
        });

      test("nothing owed, and the customer writes: A answers once", async () => {
        const c = await w.conversation();
        await w.handOver(c, "A", "B");
        await breaks("B");
        await w.write(c, "oi");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
      });

      for (const owes of [true, false])
        test(`and A the same, ${owes ? "an answer owed" : "a new message"}: the team gets it`, async () => {
          const c = owes ? await owedToB() : await w.conversation();
          if (!owes) await w.handOver(c, "A", "B");
          await breaks("B");
          await breaks("A");
          if (!owes) await w.write(c, "oi");
          await w.settle();
          answeredByTeam(c);
        });

      test("after the handover ended, A owing it: the team gets it", async () => {
        const c = await owedToB();
        await suDb.agent.update({
          where: { id: w.agent.B },
          data: { enabled: false },
        });
        await breaks("A");
        await w.settle();
        answeredByTeam(c);
      });
    });
  }

  for (const [name, stop] of [
    ["off", { enabled: false }],
    ["only watching", { mode: "monitoring" }],
    ["in test and never activated here", { mode: "test" }],
  ] as const)
    for (const owes of [true, false])
      test(`A ${name}, ${owes ? "an answer owed" : "a new message"}: the team gets it`, async () => {
        const c = owes ? await owedToB() : await w.conversation();
        if (!owes) await w.handOver(c, "A", "B");
        await suDb.agent.update({ where: { id: w.agent.A }, data: stop });
        await deleted("B");
        if (!owes) await w.write(c, "oi", ["B"]);
        await w.settle();
        answeredByTeam(c);
      });

  test("A only watching, the handover over: it still reads what came for B, and the team gets it", async () => {
    const c = await owedToB();
    await w.write(c, "E aceita boleto?");
    await suDb.agent.update({
      where: { id: w.agent.A },
      data: { mode: "monitoring" },
    });
    await suDb.agent.update({
      where: { id: w.agent.B },
      data: { enabled: false },
    });
    const read = () =>
      suDb.schedulerJob.count({
        where: { tenantId: w.tenantId, kind: "INGEST_MESSAGE" },
      });
    const before = await read();
    await w.settle();
    answeredByTeam(c);
    expect(await read()).toBeGreaterThan(before);
  });

  for (const owes of [true, false])
    test(`A's schedule closed, ${owes ? "an answer owed" : "a new message"}: the team gets it`, async () => {
      const c = owes ? await owedToB() : await w.conversation();
      if (!owes) await w.handOver(c, "A", "B");
      const day = (new Date().getUTCDay() + 3) % 7;
      const hours = await suDb.businessHours.create({
        data: {
          tenantId: w.tenantId,
          name: "Nunca agora",
          timezone: "UTC",
          windows: [{ day, start: "09:00", end: "10:00" }],
        },
      });
      await suDb.agent.update({
        where: { id: w.agent.A },
        data: {
          businessHoursId: hours.id,
          settings: { availability: { enabled: true } },
        },
      });
      await deleted("B");
      if (!owes) await w.write(c, "oi");
      await w.settle();
      answeredByTeam(c);
    });

  test("one read of the credential failed: B still has it, and answers", async () => {
    const c = await owedToB();
    blip = true;
    await w.settle1();
    expect(blip).toBe(false);
    expect((await last(c))?.endedAt).toBeNull();
    await w.settle();
    expect(w.answers(c.number)).toEqual(["B"]);
  });

  test("the credential could not be read: it is tried again, and B answers", async () => {
    const c = await owedToB();
    vaultDown = true;
    for (let i = 0; i < 3; i++) await w.settle1();
    expect(w.answers(c.number)).toEqual([]);
    expect((await last(c))?.endedAt).toBeNull();
    expect(w.cw.at(c.number).status).toBe("pending");
    vaultDown = false;
    await w.settle();
    expect(w.answers(c.number)).toEqual(["B"]);
  });

  test("A's credential could not be read: nothing is decided until it is", async () => {
    const c = await owedToB();
    await BREAKS["no credential"]?.("B");
    vaultDown = true;
    for (let i = 0; i < 3; i++) await w.settle1();
    expect(w.cw.at(c.number).status).toBe("pending");
    expect((await last(c))?.endedAt).toBeNull();
    vaultDown = false;
    await w.settle();
    expect(w.answers(c.number)).toEqual(["A"]);
  });

  test("its credential deleted while its reply is being sent, and the customer writes again: that reply is the answer to the first, and A answers the second", async () => {
    const c = await owedToB();
    const sending = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    w.onSend(async (who) => {
      if (who !== "B") return;
      w.onSend(null);
      sending.resolve();
      await go.promise;
    });
    const first = w.settle1();
    await sending.promise;
    await deleted("B");
    await w.write(c, "E aceita boleto?");
    await w.settle1();
    expect((await last(c))?.endedAt).toBeNull();
    go.resolve();
    await first;
    await w.settle();
    expect(w.answers(c.number)).toEqual(["B", "A"]);
    expect(w.cw.at(c.number).status).toBe("pending");
  });

  const pass = () =>
    runScopedOn(appDb, w.ctx, (db) =>
      armHeldConversations(db, {
        tenantId: w.tenantId,
        inboxId: w.inbox.X,
        sameSpan: false,
      }),
    );
  const noFlush = () =>
    suDb.schedulerJob.deleteMany({
      where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
    });

  for (const owes of [true, false])
    for (const holder of [NOBODY, botOf("A"), botOf("B")])
      test(`its job lost, ${owes ? "an answer owed" : "a new message"}, held by ${holder.id ?? "nobody"}: the pass over the inbox has it answered`, async () => {
        const c = owes ? await owedToB(holder) : await w.conversation(holder);
        if (!owes) {
          await w.handOver(c, "A", "B");
          await w.write(c, "oi");
        }
        await deleted("B");
        await noFlush();
        await pass();
        await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
      });

  test("the pass arms nothing for an agent that runs, in test and silent there or not", async () => {
    const [c, quiet] = [await w.conversation(), await w.conversation()];
    await w.handOver(c, "A", "C");
    await w.handOver(quiet, "A", "B");
    await w.write(c, "oi");
    await w.write(quiet, "oi");
    await suDb.agent.update({
      where: { id: w.agent.B },
      data: { mode: "test" },
    });
    await noFlush();
    await pass();
    await w.settle();
    expect(
      await suDb.schedulerJob.count({
        where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
      }),
    ).toBe(0);
    expect((await last(c))?.endedAt).toBeNull();
    expect((await last(quiet))?.endedAt).toBeNull();
  });

  describe("the five minutes until the team gets it", () => {
    const aged = async () => {
      const job = await suDb.schedulerJob.findFirstOrThrow({
        where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
      });
      await suDb.schedulerJob.update({
        where: { id: job.id },
        data: {
          status: "PENDING",
          payload: {
            ...(job.payload as object),
            burstStartedAt: Date.now() - 6 * 60_000,
          },
        },
      });
    };

    test("B's turn takes longer than them, and another run comes: one answer, and not the team", async () => {
      const c = await owedToB();
      await aged();
      let reached = () => {};
      let go = () => {};
      const running = new Promise<void>((r) => {
        reached = r;
      });
      const free = new Promise<void>((r) => {
        go = r;
      });
      w.duringModel(async (who) => {
        if (who !== "B") return;
        w.duringModel(null);
        reached();
        await free;
      });
      const first = w.settle1();
      await running;
      await aged();
      const second = w.settle1();
      expect(w.cw.at(c.number).status).toBe("pending");
      go();
      await Promise.all([first, second]);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    for (const busy of [true, false])
      test(`past them with B's run answering nothing, ${busy ? "a turn still on the thread: it waits" : "nobody on it: the team gets it"}`, async () => {
        const c = await owedToB();
        await aged();
        const thread = resolveGraphThreadId(
          w.tenantId,
          w.instanceId,
          c.number,
          410_000 + c.number,
        );
        // Chatwoot no longer has the message, so B's run ends with it still owed.
        w.page(c.number).splice(0);
        if (busy) markTurnInFlight(thread);
        try {
          await w.settle1();
          expect(w.cw.at(c.number).status).toBe(busy ? "pending" : "open");
        } finally {
          if (busy) clearTurnInFlight(thread);
        }
        await w.settle();
        answeredByTeam(c);
      });
  });

  test("a handover long over and nothing owed, A's settings refused: tried again as in any conversation, and then the team", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "B");
    await w.handOver(c, "B", "A");
    await BREAKS["settings that name no model"]?.("A");
    await w.write(c, "Qual o preço?");
    await w.settle();
    answeredByTeam(c);
  });

  describe("debounce off, a message waiting for the turn that hands the conversation over", () => {
    // A's turn on one message; another comes and waits for it, and then `meanwhile` runs.
    const waiting = async (
      meanwhile: (c: { id: bigint; number: number }, m1: number) => unknown,
      o: { audio?: true } = {},
    ) => {
      await suDb.agent.updateMany({
        where: { tenantId: w.tenantId },
        data: { settings: { debounce: { enabled: false } } },
      });
      const c = await w.conversation();
      let second: Promise<number> | null = null;
      const naps = spyOn(Bun, "sleep");
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        const m1 = Number(w.page(c.number).at(-1)?.id);
        second = o.audio
          ? w.write(c, "", undefined, [{ id: 9, file_type: "audio" }])
          : w.write(c, "E aceita boleto?");
        await until("the second turn to wait for this one", () =>
          naps.mock.calls.some(([ms]) => ms === TURN_POLL_MS),
        );
        await meanwhile(c, m1);
      });
      w.says(w.silence("A"));
      await w.write(c, "Qual o preço do plano anual?");
      await second;
      naps.mockRestore();
      w.says(null);
      await w.settle();
      return c;
    };

    for (const owes of [true, false])
      test(`${owes ? "it leaves its own message owed" : "it owes nothing"}: B answers the one that waited`, async () => {
        const c = await waiting((at, m1) =>
          w.handOver(at, "A", "B", owes ? [m1] : []),
        );
        expect(new Set(w.answers(c.number))).toEqual(new Set(["B"]));
        expect(w.asked.at(-1)?.text).toContain("E aceita boleto?");
        expect((await last(c))?.toAgentId).toBe(w.agent.B);
      });

    test("a voice note nobody transcribed: B answers it", async () => {
      const c = await waiting((at) => w.handOver(at, "A", "B"), {
        audio: true,
      });
      expect(new Set(w.answers(c.number))).toEqual(new Set(["B"]));
    });

    for (const how of ["answered", "chose silence on", "was refused"])
      test(`B ${how} it before the turn that waited stood down: B is not asked again`, async () => {
        const c =
          how === "was refused" ? await w.conversation() : await owedToB();
        if (how === "was refused") {
          // A gate closes what it refuses as a range, without naming each message.
          await w.handOver(c, "A", "B");
          const m = await w.write(c, "oi");
          await noFlush();
          await suDb.conversation.update({
            where: { id: c.id },
            data: { replyClaimFloorMessageId: 0 },
          });
          await suDb.replyDispensal.create({
            data: {
              tenantId: w.tenantId,
              conversationId: c.id,
              fromMessageId: null,
              toMessageId: m,
            },
          });
        }
        if (how !== "answered") w.says(w.silence("B"));
        await w.settle();
        w.says(null);
        const cut = () =>
          runScopedOn(appDb, w.ctx, (db) =>
            passCutTurnOn(db, {
              tenantId: w.tenantId,
              instanceId: w.instanceId,
              conversationId: c.number,
              agentId: w.agent.A,
              acted: false,
              silenced: false,
            }),
          );
        const asked = w.asked.length;
        expect(await cut()).toBe("owed");
        await w.settle();
        expect(w.answers(c.number)).toEqual(how === "answered" ? ["B"] : []);
        expect(w.asked).toHaveLength(asked);
      });

    for (const how of ["given back", "B unable to run"])
      test(`and A has it again by then, ${how}: A answers`, async () => {
        const c = await waiting(async (at) => {
          await w.handOver(at, "A", "B");
          if (how === "given back") await w.handOver(at, "B", "A");
          else
            await suDb.conversationHandover.updateMany({
              where: { conversationId: at.id },
              data: { endedAt: new Date(), endReason: "AGENT_CANNOT_RUN" },
            });
          w.says(null);
        });
        expect(new Set(w.answers(c.number))).toEqual(new Set(["A"]));
        expect(w.asked.at(-1)?.text).toContain("E aceita boleto?");
        expect(w.cw.at(c.number).status).toBe("pending");
      });

    test("B in test and never activated there: the team gets it", async () => {
      const c = await waiting(async (at) => {
        await suDb.agent.update({
          where: { id: w.agent.B },
          data: { mode: "test" },
        });
        await w.handOver(at, "A", "B");
      });
      answeredByTeam(c);
    });

    test("whether it was handed over could not be read: the one who has it answers", async () => {
      const c = await waiting(async (at) => {
        await w.handOver(at, "A", "B");
        await w.handOver(at, "B", "A");
        w.says(null);
        lostRead = true;
      });
      expect(lostRead).toBe(false);
      expect(new Set(w.answers(c.number))).toEqual(new Set(["A"]));
      expect(w.asked.at(-1)?.text).toContain("E aceita boleto?");
      expect(w.cw.at(c.number).status).toBe("pending");
    });
  });
});
