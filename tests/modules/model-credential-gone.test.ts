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
import * as threadClaim from "@/graph/thread-claim";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import { asProviderFailure } from "@/lib/provider-failure";
import { updateAgent } from "@/modules/agents/service";
import { bindInbox } from "@/modules/chatwoot/management";
import * as failureNote from "@/modules/conversations/failure-note";
import { releaseHeldConversation } from "@/modules/conversations/held-release";
import { dbProbeFailed } from "@/tests/db-gate";
import { botOf, handoverWorld } from "../utils/handover-world";
import { until } from "../utils/poll";

// An agent that is on and should answer, with no credential its model can use: the customer waits on
// nobody, so the team gets the conversation and is told why. Any other reason it has to stay quiet wins.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
// How many of the next reads of a credential fail.
let failingReads = 0;
// Whether those that fail are only the ones from here on.
let failFrom: () => boolean = () => true;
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
        vaultEntry: {
          findFirst: async ({ args, query }) => {
            if (failingReads > 0 && failFrom()) {
              failingReads -= 1;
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

const WHY = "a credencial do modelo deste agente não está disponível";

describe.skipIf(!dbUp)("the model credential is gone", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `credential-gone-${process.pid}`,
    });
  });
  // The direct turn tells the team with a client of its own: here, the one of this Chatwoot.
  const { announceFailedTurn, readDirectFence } = failureNote;
  const inThisChatwoot = () => ({ makeClient: w.makeClient as never });
  const spies = [
    spyOn(failureNote, "announceFailedTurn").mockImplementation((p) =>
      announceFailedTurn({ ...p, deps: p.deps ?? inThisChatwoot() }),
    ),
    spyOn(failureNote, "readDirectFence").mockImplementation((p) =>
      readDirectFence({ ...p, deps: p.deps ?? inThisChatwoot() }),
    ),
  ];
  beforeEach(async () => {
    failingReads = 0;
    failFrom = () => true;
    await w.reset();
  });
  afterAll(async () => {
    for (const spy of spies) spy.mockRestore();
    await w.end();
  });

  type Conv = Awaited<ReturnType<typeof w.conversation>>;
  const agentA = (data: object) =>
    suDb.agent.update({ where: { id: w.agent.A }, data });
  const debounce = (on: boolean) =>
    agentA({
      settings: { debounce: { enabled: on, windowSeconds: 5 } },
    });
  const ownKey = async () => {
    const { id } = await suDb.vaultEntry.create({
      data: {
        tenantId: w.tenantId,
        name: crypto.randomUUID(),
        secret: encryptJson("sk-own"),
      },
    });
    await agentA({
      modelConfig: {
        provider: "openai",
        model: "gpt-4o-mini",
        credentialRef: `vault:${id}`,
      },
    });
    return id;
  };
  const GONE: Record<string, (id: bigint) => Promise<unknown>> = {
    deleted: (id) => suDb.vaultEntry.delete({ where: { id } }),
    "still to be filled": (id) =>
      suDb.vaultEntry.update({
        where: { id },
        data: { status: "pending", secret: encryptJson({}) },
      }),
    "of another kind": (id) =>
      suDb.vaultEntry.update({
        where: { id },
        data: { kind: "google_oauth", secret: encryptJson({ a: 1 }) },
      }),
  };
  // A schedule that opens on another day.
  const neverNow = async () =>
    (
      await suDb.businessHours.create({
        data: {
          tenantId: w.tenantId,
          name: crypto.randomUUID(),
          timezone: "UTC",
          windows: [
            {
              day: (new Date().getUTCDay() + 3) % 7,
              start: "09:00",
              end: "10:00",
            },
          ],
        },
      })
    ).id;
  const gone = async () => GONE.deleted?.(await ownKey());
  const notes = (c: Conv) =>
    w.cw.notes.filter((n) => n.id === c.number).map((n) => n.content);
  const toldTheTeam = (c: Conv) => {
    expect(w.cw.at(c.number).status).toBe("open");
    expect(notes(c)).toHaveLength(1);
    expect(notes(c)[0]).toContain(WHY);
  };
  // The second message is mirrored, its own turn waiting for the first.
  const arrived = (c: Conv) =>
    until(
      "the second message to be mirrored",
      async () =>
        (await w.row(c.id)).lastInboundMessageId ===
        w.page(c.number).at(-1)?.id,
    );
  const jobs = (kind: "DEBOUNCE" | "DELIVERY_RECOVERY" | "RESUME_AT_OPENING") =>
    suDb.schedulerJob.findMany({ where: { tenantId: w.tenantId, kind } });

  for (const waits of [true, false])
    describe(waits ? "debounce on" : "debounce off", () => {
      beforeEach(async () => {
        await debounce(waits);
      });

      for (const [name, breaks] of Object.entries(GONE))
        test(`${name}: the team gets it at once, with the reason`, async () => {
          await breaks(await ownKey());
          const c = await w.conversation();
          await w.write(c, "Qual o preço?");
          if (waits) await w.settle1();
          toldTheTeam(c);
          expect(w.answers(c.number)).toEqual([]);
          expect(w.asked).toEqual([]);
          await w.settle();
          toldTheTeam(c);
        });

      test("gone while the agent answers, and the customer writes again", async () => {
        const id = await ownKey();
        const c = await w.conversation();
        let second: Promise<unknown> | null = null;
        w.duringModel(async () => {
          w.duringModel(null);
          await GONE.deleted?.(id);
          second = w.write(c, "E aceita boleto?");
          if (waits) await second;
          else await arrived(c);
        });
        await w.write(c, "Qual o preço?");
        await w.settle1();
        await second;
        await w.settle();
        toldTheTeam(c);
        expect(w.answers(c.number)).toEqual([]);
      });

      test("gone as the first answer leaves, the customer already waiting on a second", async () => {
        const id = await ownKey();
        const c = await w.conversation();
        let second: Promise<unknown> | null = null;
        w.onSend(async () => {
          w.onSend(null);
          await GONE.deleted?.(id);
          second = w.write(c, "E aceita boleto?");
          if (waits) await second;
          else await arrived(c);
        });
        await w.write(c, "Qual o preço?");
        await w.settle1();
        await second;
        await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
        toldTheTeam(c);
      });

      test("back with the agent within the half hour: it opens again, with no second note", async () => {
        await gone();
        const c = await w.conversation();
        await w.write(c, "Qual o preço?");
        await w.settle();
        toldTheTeam(c);
        await suDb.conversation.update({
          where: { id: c.id },
          data: { statusClaimUntil: null },
        });
        await w.move(c, { status: "pending" });
        expect((await w.row(c.id)).status).toBe("pending");
        await w.write(c, "Alguém?");
        await w.settle();
        toldTheTeam(c);
      });

      // Each of them leaves the conversation as it does with the credential in place.
      const closed = async () => agentA({ businessHoursId: await neverNow() });
      const QUIET: Record<string, () => Promise<unknown>> = {
        off: () => agentA({ enabled: false }),
        "only watching": () => agentA({ mode: "monitoring" }),
        "in test and never activated here": () => agentA({ mode: "test" }),
        "outside its schedule": closed,
      };
      for (const [name, stop] of Object.entries(QUIET))
        for (const [how, breaks] of Object.entries(GONE))
          test(`${name}, and its credential ${how}: as with it in place`, async () => {
            const run = async (broken: boolean) => {
              await w.reset();
              await debounce(waits);
              const id = await ownKey();
              if (broken) await breaks(id);
              await stop();
              const c = await w.conversation();
              await w.write(c, "Qual o preço?");
              // Its opening is another moment, with a test of its own.
              if (stop !== closed) await w.settle();
              return {
                status: w.cw.at(c.number).status,
                notes: notes(c),
                answers: w.answers(c.number),
                asked: w.asked.length,
              };
            };
            const broken = await run(true);
            expect(broken).toEqual(await run(false));
            expect(broken.notes.join()).not.toContain(WHY);
          });

      test("a person has it: nothing is opened or said", async () => {
        await gone();
        const c = await w.conversation({ type: "User", id: 5 });
        await w.write(c, "Qual o preço?");
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(notes(c)).toEqual([]);
      });

      test("one read of the credential failed: it is tried again, and the agent answers once", async () => {
        await ownKey();
        w.handsToRecovery();
        failingReads = 1;
        const c = await w.conversation();
        await w.write(c, "Qual o preço?");
        await w.settle();
        expect(failingReads).toBe(0);
        expect(w.answers(c.number)).toEqual(["A"]);
        expect(w.asked).toHaveLength(1);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(notes(c)).toEqual([]);
      });

      test("it can never be read: the team gets it, once the tries run out", async () => {
        await ownKey();
        w.handsToRecovery();
        failingReads = Number.POSITIVE_INFINITY;
        const c = await w.conversation();
        await w.write(c, "Qual o preço?");
        await w.settle1();
        expect(w.cw.at(c.number).status).toBe("pending");
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("open");
        expect(notes(c)).toHaveLength(1);
        expect(w.asked).toEqual([]);
      });
    });

  for (const [how, data] of [
    ["switched off", { enabled: false }],
    ["put to monitor", { mode: "monitoring" }],
  ] as const)
    test(`gone, and the agent ${how} while the second message waits its turn: as with it in place`, async () => {
      await debounce(false);
      const waits = spyOn(threadClaim, "waitForTurnToClear");
      const outcome = async (breaks: boolean) => {
        const key = await ownKey();
        const c = await w.conversation();
        let second: Promise<unknown> | null = null;
        w.duringModel(async () => {
          w.duringModel(null);
          if (breaks) await GONE.deleted?.(key);
          const before = waits.mock.calls.length;
          second = w.write(c, "E aceita boleto?");
          await arrived(c);
          await until(
            "the second turn to wait for this one",
            async () => waits.mock.calls.length > before,
          );
          await agentA(data);
        });
        await w.write(c, "Qual o preço?");
        // Ahead of the pass that opens what a switched-off agent left.
        await second;
        await w.settle();
        await agentA({ enabled: true, mode: "production" });
        return {
          status: w.cw.at(c.number).status,
          notes: notes(c),
          answers: w.answers(c.number),
        };
      };
      try {
        const inPlace = await outcome(false);
        expect(await outcome(true)).toEqual(inPlace);
      } finally {
        waits.mockRestore();
      }
    });

  test("put in test between the message and the flush: nothing is opened", async () => {
    await gone();
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    await agentA({ mode: "test" });
    await w.settle();
    expect(w.cw.at(c.number).status).toBe("pending");
    expect(notes(c)).toEqual([]);
  });

  test("the flush spends no retry on it", async () => {
    await gone();
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    await w.settle1();
    expect(await jobs("DEBOUNCE")).toMatchObject([
      { status: "DEAD", attempts: 0 },
    ]);
  });

  test("a message deleted before the flush calls nobody", async () => {
    await gone();
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    w.cw.messages.set(c.number, []);
    await w.settle();
    expect(w.cw.at(c.number).status).toBe("pending");
    expect(notes(c)).toEqual([]);
  });

  test("a lost delivery recovered without it: the team is told once, on the first try", async () => {
    await debounce(false);
    const id = await ownKey();
    w.handsToRecovery();
    failingReads = 1;
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    await GONE.deleted?.(id);
    await w.settle1();
    toldTheTeam(c);
    await w.settle();
    toldTheTeam(c);
    expect(await jobs("DELIVERY_RECOVERY")).toMatchObject([{ attempts: 0 }]);
  });

  test("owed to the opening of the schedule: the team gets it then, with the reason", async () => {
    await gone();
    const now = new Date();
    const at = new Date(now.getTime() + 2 * 3_600_000);
    const hh = String(at.getUTCHours()).padStart(2, "0");
    const { id } = await suDb.businessHours.create({
      data: {
        tenantId: w.tenantId,
        name: crypto.randomUUID(),
        timezone: "UTC",
        windows: [{ day: at.getUTCDay(), start: `${hh}:00`, end: `${hh}:59` }],
      },
    });
    await agentA({
      businessHoursId: id,
      settings: {
        debounce: { enabled: false },
        availability: {
          enabled: true,
          outOfHoursAction: "answer_at_opening",
        },
      },
    });
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    const before = notes(c).length;
    await w.settle();
    expect(w.cw.at(c.number).status).toBe("open");
    expect(notes(c).slice(before).join()).toContain(WHY);
  });

  // The last thing a job that died leaves of its failure is its text.
  for (const [name, error] of [
    ["the turn", new ModelCredentialUnavailableError()],
    ["a job that died", new ModelCredentialUnavailableError().message],
  ] as const)
    test(`told by ${name} while another turn runs: the team gets it after that one`, async () => {
      await gone();
      const c = await w.conversation();
      const messageId = await w.write(c, "Qual o preço?");
      await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
      const thread = resolveGraphThreadId(
        w.tenantId,
        w.instanceId,
        c.number,
        410_000 + c.number,
      );
      markTurnInFlight(thread);
      try {
        await failureNote.announceFailedTurn({
          tenantId: w.tenantId,
          instanceId: w.instanceId,
          chatwootConversationId: c.number,
          assess: async () => ({ path: "job", deadLettered: true }),
          aboutMessageId: messageId,
          error,
          base: appDb,
          deps: { makeClient: w.makeClient as never },
        });
        expect(w.cw.at(c.number).status).toBe("pending");
      } finally {
        clearTurnInFlight(thread);
      }
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
      expect(notes(c)).toHaveLength(1);
    });

  // The month's budget is spent while `run` runs.
  const overBudget = async (run: () => Promise<unknown>) => {
    const where = { id: w.tenantId };
    const { settings } = await suDb.tenant.findUniqueOrThrow({
      where,
      select: { settings: true },
    });
    await suDb.tenant.update({
      where,
      data: {
        settings: {
          spendCeiling: {
            enabled: true,
            monthlyInboxUsd: 1,
            overCeilingMessage: "Volto já.",
          },
        },
      },
    });
    await suDb.spendCostSnapshot.create({
      data: {
        tenantId: w.tenantId,
        source: "inbox",
        monthStart: new Date(
          Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
        ),
        costUsd: 50,
        polledAt: new Date(),
      },
    });
    try {
      await run();
    } finally {
      await suDb.tenant.update({ where, data: { settings: settings ?? {} } });
      await suDb.spendCostSnapshot.deleteMany({
        where: { tenantId: w.tenantId },
      });
    }
  };

  test("over the budget as well: the flush names the credential, and not the budget", async () => {
    await gone();
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    await overBudget(() => w.settle());
    expect(w.sent).toEqual([]);
    toldTheTeam(c);
  });

  for (const authorized of [true, false])
    test(`over the budget as well, debounce off, a contact ${authorized ? "it serves: the credential is named" : "it does not serve: refused as ever"}`, async () => {
      await gone();
      await agentA({
        settings: {
          debounce: { enabled: false },
          contactAuth: {
            enabled: true,
            url: "https://203.0.113.9:9443/check",
            denyMessage: "NEGADO",
            handoffEnabled: false,
          },
        },
      });
      let asked = 0;
      w.authFetch((async () => {
        asked += 1;
        return Response.json({ authorized });
      }) as unknown as typeof fetch);
      const c = await w.conversation();
      await overBudget(async () => {
        await w.write(c, "Qual o preço?");
        await w.settle();
      });
      expect(asked).toBe(1);
      expect(w.sent.map((s) => s.content)).toEqual(
        authorized ? [] : ["NEGADO"],
      );
      if (authorized) return toldTheTeam(c);
      expect(w.cw.at(c.number).status).toBe("pending");
      expect(notes(c).join()).not.toContain(WHY);
    });

  test("handed to another agent, and neither of them has it: the team is told why, once in the half hour", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "B");
    for (const id of [w.agent.A, w.agent.B])
      await suDb.agent.update({
        where: { id },
        data: {
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: "vault:999999999",
          },
        },
      });
    await w.write(c, "Qual o preço?");
    await w.settle();
    toldTheTeam(c);
    await w.move(c, { status: "pending" });
    await w.write(c, "Alguém?");
    await w.settle();
    toldTheTeam(c);
  });

  test("handed to an agent whose settings are refused, and the inbox's agent has it gone: the team is told why", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "B");
    await suDb.agent.update({
      where: { id: w.agent.B },
      data: { modelConfig: { provider: "nobody", model: 7 } },
    });
    await gone();
    await w.write(c, "Qual o preço?");
    await w.settle();
    toldTheTeam(c);
  });

  for (const [name, mode, told] of [
    ["the team is told why", "production", true],
    ["in test, never activated here: not for the credential", "test", false],
  ] as const)
    test(`switched on with a message waiting, ${name}`, async () => {
      await gone();
      const c = await w.conversation();
      await w.write(c, "Qual o preço?");
      // Its flush was lost, and the agent was off meanwhile.
      await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
      await agentA({ enabled: false, mode });
      await updateAgent(w.ctx, w.agent.A, { enabled: true }, appDb);
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
      if (told) return toldTheTeam(c);
      expect(notes(c).join()).not.toContain(WHY);
    });

  for (const waiting of [true, false])
    test(`the inbox goes to an agent without it, ${waiting ? "a customer waiting: the team is told why" : "nobody waiting: no note"}`, async () => {
      const c = await w.conversation(botOf("A"));
      await w.write(c, "Qual o preço?");
      if (waiting)
        await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
      else await w.settle();
      await suDb.agent.update({
        where: { id: w.agent.C },
        data: {
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: "vault:999999999",
          },
        },
      });
      await bindInbox(
        w.ctx,
        w.inbox.X,
        w.agent.C,
        { makeClient: w.makeClient as never },
        appDb,
      );
      await w.settle();
      if (waiting) return toldTheTeam(c);
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(notes(c)).toEqual([]);
    });

  for (const [failing, told] of [
    [1, true],
    [Number.POSITIVE_INFINITY, false],
  ] as const)
    test(`the reason cannot be read ${told ? "once" : "at all"} after the opening: ${told ? "it is read again, and the team is told" : "the team has it all the same"}`, async () => {
      const c = await w.conversation(botOf("A"));
      await w.write(c, "Qual o preço?");
      await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
      await suDb.agent.update({
        where: { id: w.agent.C },
        data: {
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: "vault:999999999",
          },
        },
      });
      failFrom = () => w.cw.at(c.number).status === "open";
      failingReads = failing;
      await bindInbox(
        w.ctx,
        w.inbox.X,
        w.agent.C,
        { makeClient: w.makeClient as never },
        appDb,
      );
      expect(
        await releaseHeldConversation({
          tenantId: w.tenantId,
          conversationDbId: c.id,
          base: appDb,
          makeClient: w.makeClient as never,
        }),
      ).toBe("team");
      expect(failingReads).toBe(told ? 0 : Number.POSITIVE_INFINITY);
      if (told) return toldTheTeam(c);
      expect(w.cw.at(c.number).status).toBe("open");
      expect(notes(c)).toEqual([]);
    });

  test("handed to an agent that is well and closed for now: the inbox's agent is not blamed", async () => {
    await suDb.agent.update({
      where: { id: w.agent.B },
      data: { businessHoursId: await neverNow() },
    });
    const c = await w.conversation();
    const id = await w.write(c, "Qual o preço?");
    await suDb.schedulerJob.deleteMany({ where: { tenantId: w.tenantId } });
    await w.handOver(c, "A", "B", [id]);
    await gone();
    await w.settle();
    expect(w.cw.at(c.number).status).toBe("open");
    expect(notes(c).join()).not.toContain(WHY);
  });

  // The provider whose key is optional: an empty one is not what says it cannot run.
  test("handed to an agent of an OpenAI-compatible endpoint: the inbox's agent answers", async () => {
    const c = await w.conversation();
    await w.handOver(c, "A", "B");
    await suDb.agent.update({
      where: { id: w.agent.B },
      data: {
        modelConfig: {
          provider: "openai-compatible",
          model: "local",
          baseURL: "https://llm.example.com/v1",
          credentialRef: "vault:999999999",
        },
      },
    });
    await w.write(c, "Qual o preço?");
    await w.settle();
    expect(w.answers(c.number)).toEqual(["A"]);
    expect(w.cw.at(c.number).status).toBe("pending");
    expect((await jobs("DEBOUNCE")).map((j) => j.status)).not.toContain("DEAD");
  });

  for (const waits of [true, false])
    test(`debounce ${waits ? "on" : "off"}: the thread is enrolled in no experiment`, async () => {
      await debounce(waits);
      const { id } = await suDb.experiment.create({
        data: {
          tenantId: w.tenantId,
          name: crypto.randomUUID(),
          agentId: w.agent.A,
          enabled: true,
          variants: [{ key: "only", weight: 1, systemPrompt: "VARIANTE" }],
        },
      });
      const enrolled = () =>
        suDb.promptVariantAssignment.count({ where: { experimentId: id } });
      await gone();
      const c = await w.conversation();
      await w.write(c, "Qual o preço?");
      await w.settle();
      toldTheTeam(c);
      expect(await enrolled()).toBe(0);
      await ownKey();
      const answered = await w.conversation();
      await w.write(answered, "Qual o preço?");
      await w.settle();
      expect(await enrolled()).toBe(1);
    });

  test("the persona's token does not open: no recovery is armed, since it would read the same", async () => {
    await debounce(false);
    w.handsToRecovery();
    await suDb.chatwootAgentBot.updateMany({
      where: { tenantId: w.tenantId, agentId: w.agent.A },
      data: { accessToken: "not encrypted" },
    });
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    expect(await jobs("DELIVERY_RECOVERY")).toEqual([]);
    expect(w.answers(c.number)).toEqual([]);
  });

  test("a provider's refusal is not taken for it", async () => {
    await debounce(false);
    w.duringModel(async () => {
      throw asProviderFailure(
        Object.assign(new Error("bad key"), { status: 401 }),
      );
    });
    const c = await w.conversation();
    await w.write(c, "Qual o preço?");
    await w.settle();
    expect(w.cw.at(c.number).status).toBe("open");
    expect(notes(c).join()).not.toContain(WHY);
  });
});
