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
import type { TenantContext } from "@/lib/tenancy";
import {
  handOverByPerson,
  handoverRequestHandler,
} from "@/modules/conversations/handover-request";
import {
  getConversationDetail,
  returnConversationToAgent,
} from "@/modules/conversations/service";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { conversationHandover } from "@/modules/mcp/write-conversations";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { clearFlowLog, flowLogRows } from "../utils/flowlog";
import { handoverWorld, PERSON, type Who } from "../utils/handover-world";
import { personData } from "../utils/person";

// A request for a handover that outlives the call that asked for it: every state it can be left in, against
// whoever acts on the conversation next. An old request never moves a conversation that changed hands since,
// and each one ends with one line that says how. And who the line says asked.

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

run("how a request for a handover ends", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  let ana = 0n;
  beforeAll(async () => {
    w = await handoverWorld({ su: suDb, app: appDb, slug: "request-ends" });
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
  beforeEach(async () => {
    await w.reset();
    await clearFlowLog(suDb, { tenantId: w.tenantId });
    await suDb.auditLog.deleteMany({ where: { tenantId: w.tenantId } });
  });

  type Conv = { id: bigint; number: number };
  const deps = () => ({ makeClient: w.makeClient as never });
  const person = (c: Conv, to: Who, as: Partial<TenantContext> = {}) =>
    handOverByPerson(
      { ...w.ctx, userId: ana, ...as },
      c.id,
      w.agent[to],
      deps(),
      appDb,
    );
  const set = (who: Who, data: object) =>
    suDb.agent.update({ where: { id: w.agent[who] }, data });
  const requests = () =>
    suDb.handoverRequest.count({ where: { tenantId: w.tenantId } });
  const expires = () =>
    suDb.handoverRequest.updateMany({
      where: { tenantId: w.tenantId },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
  const job = async () => {
    const row = await suDb.schedulerJob.findFirstOrThrow({
      where: { tenantId: w.tenantId, kind: "HANDOVER_REQUEST" },
    });
    return () =>
      handoverRequestHandler(row as unknown as ClaimedJob, appDb, deps());
  };
  const lines = async (c: Conv) =>
    (
      await flowLogRows(suDb, {
        where: { conversationId: c.id, stage: "handover" },
        orderBy: { id: "asc" },
      })
    ).map((l) => l.detail as Record<string, unknown>);
  const ended = async (c: Conv) =>
    (await lines(c)).map(
      (d) => `${d.result} ${(d.to as { name: string }).name.slice(-1)}`,
    );

  // A request, to B when nothing else is said, whose process died, after Chatwoot brought the conversation back or with the team still
  // having it. `meanwhile` runs as it comes back, before our side hears of it.
  const leftBy = async (
    how: "back" | "team",
    as: Partial<TenantContext> = {},
    meanwhile?: () => Promise<unknown>,
    to: Who = "B",
  ): Promise<Conv> => {
    const c = await w.conversation(PERSON, { status: "open" });
    w.say(c.number, {
      content: "Qual o preço?",
      message_type: 0,
      sender: { id: 77, type: "contact" },
    });
    const dies = async () => {
      w.cw.failing.add(c.number);
      await meanwhile?.();
    };
    if (how === "team")
      w.cw.onBeforeWrite(() => {
        throw new Error("the process is gone");
      });
    else w.cw.onAssign(dies);
    expect((await person(c, to, as)).outcome).toBe("in-progress");
    w.cw.onBeforeWrite(null);
    w.cw.onAssign(null);
    w.cw.failing.delete(c.number);
    return c;
  };
  // The same, past its time and not over. `had`: B has had the conversation since it came back. `back`: it
  // came back too late for that, so the inbox's agent has it.
  const overdue = async (how: "had" | "back" | "team"): Promise<Conv> => {
    const c = await leftBy(
      how === "team" ? "team" : "back",
      {},
      how === "back" ? expires : undefined,
    );
    await expires();
    const { handover } = await w.row(c.id);
    expect(handover?.toAgentId ?? null).toBe(how === "had" ? w.agent.B : null);
    return c;
  };
  const over = async (c: Conv, by: Who[], how: string[]) => {
    await w.settle();
    expect(w.answers(c.number)).toEqual(by);
    expect(await ended(c)).toEqual(how);
    expect(await requests()).toBe(0);
  };

  describe("past its time", () => {
    test("the conversation is the inbox's agent's, and a person gives it to C: C answers, and the old job moves nothing", async () => {
      const c = await overdue("back");
      const old = await job();
      expect(await person(c, "C")).toEqual({
        outcome: "handed-over",
        answersNow: true,
      });
      expect(await old()).toEqual({ outcome: "done" });
      expect(w.cw.at(c.number).status).toBe("pending");
      await over(c, ["C"], ["not_made B", "handed_over C"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("the inbox's agent hands it to C itself: C answers, and the job only ends the request", async () => {
      const c = await overdue("back");
      const last = Number(w.page(c.number).at(-1)?.id);
      expect((await w.handOver(c, "A", "C", [last])).ok).toBe(true);
      await (await job())();
      expect(w.cw.at(c.number).status).toBe("pending");
      await over(c, ["C"], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("C gets it as the job is giving it to the team: C keeps it", async () => {
      const c = await overdue("back");
      const last = Number(w.page(c.number).at(-1)?.id);
      let reads = 0;
      w.cw.onRead(async () => {
        reads += 1;
        if (reads === 3) await w.handOver(c, "A", "C", [last]);
      });
      await (await job())();
      w.cw.onRead(null);
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(w.cw.at(c.number).status).toBe("pending");
      await over(c, ["C"], ["not_made B"]);
    });

    test("the customer wrote to the inbox's agent, which is about to answer: it does", async () => {
      const c = await overdue("back");
      await w.write(c, "Alguém aí?");
      expect(await (await job())()).toMatchObject({ outcome: "reschedule" });
      expect(w.cw.at(c.number).status).toBe("pending");
      await over(c, ["A"], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("the same, with its turn running", async () => {
      const c = await overdue("back");
      const old = await job();
      let meanwhile: unknown = null;
      w.duringModel(async () => {
        w.duringModel(null);
        meanwhile = await old();
      });
      await w.write(c, "Alguém aí?");
      await over(c, ["A"], ["not_made B"]);
      expect(meanwhile).toMatchObject({ outcome: "reschedule" });
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("its agent is closed and left the message for its opening: it keeps the conversation", async () => {
      const c = await overdue("back");
      await suDb.conversation.update({
        where: { id: c.id },
        data: {
          outOfHoursMessageId: Number(w.page(c.number).at(-1)?.id),
          outOfHoursAgentId: w.agent.A,
        },
      });
      await over(c, [], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("nobody heard of it since: the team gets who waits", async () => {
      const c = await overdue("back");
      await over(c, [], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("open");
    });

    test("with the team still, and a person asks again, for C: the first ends with its line", async () => {
      const c = await overdue("team");
      const old = await job();
      expect((await person(c, "C")).outcome).toBe("handed-over");
      expect(await old()).toEqual({ outcome: "done" });
      await over(c, ["C"], ["not_made B", "handed_over C"]);
    });

    test("with the team still, and a person returns it to the inbox's agent: it stays with that one", async () => {
      const c = await overdue("team");
      const old = await job();
      await returnConversationToAgent(
        { ...w.ctx, userId: ana },
        c.id,
        deps(),
        appDb,
      );
      expect(await ended(c)).toEqual(["not_made B"]);
      expect(await old()).toEqual({ outcome: "done" });
      await over(c, [], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("with the team still, and nobody asks again: it ends, and the team keeps it", async () => {
      const c = await overdue("team");
      await over(c, [], ["not_made B"]);
      expect(w.cw.at(c.number).status).toBe("open");
    });

    test("B had it, and a person gives it on to C: both were made", async () => {
      const c = await overdue("had");
      const old = await job();
      expect(await person(c, "C")).toEqual({
        outcome: "handed-over",
        answersNow: true,
      });
      expect(await old()).toEqual({ outcome: "done" });
      await over(c, ["C"], ["handed_over B", "handed_over C"]);
    });

    test("asked for the inbox's own agent, which had it, and a person gives it on to C", async () => {
      const c = await leftBy("back", {}, undefined, "A");
      await expires();
      expect((await person(c, "C")).outcome).toBe("handed-over");
      await over(c, ["C"], ["handed_over A", "handed_over C"]);
    });

    test("B had it, the team took it, and a person asks again, for C", async () => {
      const c = await overdue("had");
      await w.move(c, { status: "open", holder: PERSON });
      expect((await person(c, "C")).outcome).toBe("handed-over");
      await over(c, ["C"], ["taken_over B", "handed_over C"]);
    });

    test("B had it, and nobody did anything since: B answers", async () => {
      const c = await overdue("had");
      await over(c, ["B"], ["handed_over B"]);
    });

    test("a person took it: the person keeps it", async () => {
      const c = await overdue("back");
      await w.move(c, { status: "open", holder: PERSON });
      await over(c, [], ["not_made B"]);
      expect(w.cw.at(c.number)).toMatchObject({ assigneeType: "User" });
    });
  });

  describe("still standing", () => {
    test("B was off as it came back, and the inbox's agent handed it to C: C keeps it with B on again", async () => {
      const c = await leftBy("back", {}, () => set("B", { enabled: false }));
      const last = Number(w.page(c.number).at(-1)?.id);
      expect((await w.handOver(c, "A", "C", [last])).ok).toBe(true);
      await set("B", { enabled: true });
      await over(c, ["C"], ["taken_over B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("the same, as the job is giving it back to the team for B being off", async () => {
      const c = await leftBy("back", {}, () => set("B", { enabled: false }));
      const last = Number(w.page(c.number).at(-1)?.id);
      let reads = 0;
      w.cw.onRead(async () => {
        reads += 1;
        if (reads === 2) await w.handOver(c, "A", "C", [last]);
      });
      await expect((await job())()).rejects.toThrow();
      w.cw.onRead(null);
      expect(w.cw.at(c.number).status).toBe("pending");
      await over(c, ["C"], ["taken_over B"]);
    });

    test("B has it, and nobody else can ask until it is over", async () => {
      const c = await leftBy("back");
      await expect(person(c, "C")).rejects.toMatchObject({
        translationKey: "errors.handoverInProgress",
      });
      await over(c, ["B"], ["handed_over B"]);
    });

    test("asked for as another person's handover was being written: only one is made", async () => {
      const c = await w.conversation();
      w.duringReading(async () => {
        w.duringReading(null);
        await suDb.handoverRequest.create({
          data: {
            tenantId: w.tenantId,
            conversationId: c.id,
            toAgentId: w.agent.B,
            toAgentName: "Agente B",
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
      });
      await expect(person(c, "C")).rejects.toMatchObject({
        translationKey: "errors.handoverInProgress",
      });
      expect((await w.row(c.id)).handover).toBeNull();
      expect(await requests()).toBe(1);
    });
  });

  describe("who asked", () => {
    const KEY = { actorType: "api_key" } as const;
    const audits = () =>
      suDb.auditLog.findMany({
        where: { tenantId: w.tenantId, action: "conversation.handover" },
        select: { actorId: true, actorType: true },
      });
    const page = async (c: Conv) => {
      const d = await getConversationDetail(w.ctx, c.id, appDb);
      return {
        ...d,
        line: d.trail.find((t) => t.kind === "handover")?.handover,
      };
    };
    const BY_KEY = { requestedBy: null, requestedByApiKey: true };
    const BY_ANA = { requestedBy: "Ana", requestedByApiKey: false };

    for (const [name, as, by, actorType, via] of [
      ["a person", {}, BY_ANA, "user", "user"],
      ["an API key", KEY, BY_KEY, "api_key", "api_key"],
    ] as const) {
      test(`${name}, of a conversation an agent has`, async () => {
        const c = await w.conversation();
        await person(c, "B", as);
        expect(await page(c)).toMatchObject({ line: by, handover: by });
        expect(await lines(c)).toMatchObject([
          { requestedByUserId: String(ana), requestedVia: via },
        ]);
        expect(await audits()).toEqual([{ actorId: ana, actorType }]);
      });

      test(`${name}, of one the team had, finished by the job`, async () => {
        const c = await leftBy("back", as);
        expect(await page(c)).toMatchObject({ handoverInProgress: by });
        await w.settle();
        expect(await page(c)).toMatchObject({ line: by, handover: by });
        expect(await lines(c)).toMatchObject([
          { requestedByUserId: String(ana), requestedVia: via },
        ]);
        expect(await audits()).toEqual([{ actorId: ana, actorType }]);
      });
    }

    for (const [name, clientId, by, via] of [
      ["a person's client", "c", BY_ANA, "mcp"],
      ["an API key", "api-key", BY_KEY, "mcp_api_key"],
    ] as const)
      test(`over MCP, ${name}`, async () => {
        const c = await w.conversation();
        expect(
          await conversationHandover(
            {
              userId: ana,
              tenantId: w.tenantId,
              clientId,
              jti: "j",
              role: "TENANT_ADMIN",
              scopes: ["mcp:read", "mcp:write"],
            } as VerifiedToken,
            {
              conversation_id: String(c.id),
              agent_id: String(w.agent.B),
              dry_run: false,
            },
            { base: appDb, ...deps() },
          ),
        ).toMatchObject({ ok: true });
        expect(await page(c)).toMatchObject({ line: by, handover: by });
        expect(await lines(c)).toMatchObject([{ requestedVia: via }]);
        expect(await audits()).toEqual([{ actorId: ana, actorType: "mcp" }]);
      });
  });
});
