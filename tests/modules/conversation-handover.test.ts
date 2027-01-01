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
import { AsyncLocalStorage } from "node:async_hooks";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import config from "@/config";
import { resolveGraphThreadId } from "@/graph/checkpointer";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import { loadAgentConfig } from "@/graph/prepare";
import { runScopedOn } from "@/lib/tenancy";
import { deleteAgent, updateAgent } from "@/modules/agents/service";
import {
  claimOfReply,
  newReplyKey,
  replySendId,
} from "@/modules/chatwoot/constants";
import { claimOpenForHumanQueue } from "@/modules/chatwoot/human-takeover";
import { bindInbox } from "@/modules/chatwoot/management";
import { armDeliveryRecovery } from "@/modules/chatwoot/recover-delivery";
import { announceFailedTurn } from "@/modules/conversations/failure-note";
import {
  previewAgentStop,
  previewInboxChange,
} from "@/modules/conversations/held-preview";
import { releaseHeldConversation } from "@/modules/conversations/held-release";
import { reengageConversation } from "@/modules/conversations/reengage";
import { responderOf } from "@/modules/conversations/responder";
import {
  getConversationDetail,
  listConversations,
} from "@/modules/conversations/service";
import { owedAmong } from "@/modules/debounce/owed";
import { resolveArmConfig } from "@/modules/debounce/service";
import { claimReplyBurst } from "@/modules/debounce/watermark";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import {
  BOT,
  botOf,
  FOREIGN_BOT,
  handoverWorld,
  INBOX,
  NOBODY,
  PERSON,
  type Who,
} from "../utils/handover-world";
import { outboundUrl } from "../utils/outbound";

// A conversation handed from the agent of its inbox to another one, end to end: the webhook and the jobs
// run as they do, and what is asserted is what the customer got and from which bot. Inbox X is A's, Y is
// C's, and conversations go from A to B.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
let inboxReads = 0;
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
      if (/^SELECT .* FROM "public"\."inboxes"/s.test(e.query)) inboxReads++;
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

describe.skipIf(!dbUp)("a conversation handed to another agent", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `handover-${process.pid}`,
    });
  });
  afterAll(async () => {
    await w?.end();
    await suDb.$disconnect();
    await appDb.$disconnect();
  });
  beforeEach(() => w.reset());

  const debounce = (who: Who, enabled: boolean) =>
    suDb.agent.update({
      where: { id: w.agent[who] },
      data: { settings: { debounce: { enabled, windowSeconds: 5 } } },
    });
  // A read m1 and handed the conversation over in that turn, saying nothing after it.
  async function handedWith(
    holder = NOBODY,
    o: { closing?: boolean; to?: Who } = {},
  ) {
    const c = await w.conversation(holder);
    let m1 = 0;
    w.duringModel(async (who) => {
      if (who !== "A") return;
      w.duringModel(null);
      m1 = Number(w.cw.messages.get(c.number)?.at(-1)?.id);
      const done = await w.handOver(c, "A", o.to ?? "B", [m1]);
      expect(done).toMatchObject({ ok: true, owed: [m1] });
    });
    w.says(
      o.closing
        ? (who) => (who === "A" ? new AIMessage("Vou passar para o B.") : null)
        : w.silence("A"),
    );
    await w.write(c, "Qual o preço do plano anual?");
    await suDb.schedulerJob.updateMany({
      where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
      data: { runAt: new Date(0) },
    });
    return { c, m1: () => m1 };
  }
  // Up to A's turn having ended: the job of B is armed and has not run.
  async function owedToB(holder = NOBODY, o: { closing?: boolean } = {}) {
    const { c, m1 } = await handedWith(holder, o);
    await w.settle1();
    w.says(null);
    expect(m1()).toBeGreaterThan(0);
    return { c, m1: m1() };
  }

  const closed = async (who: Who) => {
    const hours = await suDb.businessHours.create({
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
    await suDb.agent.update({
      where: { id: w.agent[who] },
      data: {
        businessHoursId: hours.id,
        settings: {
          debounce: { enabled: false },
          availability: {
            enabled: true,
            awayMessage: `fechado ${who}`,
            outOfHoursAction: "answer_at_opening",
          },
        },
      },
    });
    return async () => {
      await suDb.agent.update({
        where: { id: w.agent[who] },
        data: { businessHoursId: null },
      });
      await suDb.businessHours.delete({ where: { id: hours.id } });
    };
  };

  describe("who answers", () => {
    for (const on of [true, false])
      for (const [name, holder, routes] of [
        ["B's bot", botOf("B"), ["A", "B"]],
        ["B's bot, its route first", botOf("B"), ["B", "A"]],
        ["A's bot", botOf("A"), ["A"]],
        ["nobody", NOBODY, ["A"]],
      ] as const)
        test(`a new message is B's, held by ${name}, debounce ${on ? "on" : "off"}`, async () => {
          await debounce("B", on);
          const c = await w.conversation(holder);
          const beside = await w.conversation(
            holder.id === BOT.A ? holder : NOBODY,
          );
          expect(await w.handOver(c, "A", "B")).toMatchObject({ ok: true });
          await w.write(c, "oi", [...routes]);
          await w.write(beside, "oi");
          await w.settle();
          expect(w.answers(c.number)).toEqual(["B"]);
          expect(w.answers(beside.number)).toEqual(["A"]);
          expect(w.cw.at(c.number).status).toBe("pending");
        });

    test("another vendor's bot, or a person, is answered by nobody", async () => {
      for (const [holder, status] of [
        [{ type: "AgentBot", id: FOREIGN_BOT }, "pending"],
        [PERSON, "open"],
      ] as const) {
        const c = await w.conversation();
        await w.handOver(c, "A", "B");
        await w.move(c, { holder, status });
        w.cw.writes.length = 0;
        await w.write(c, "oi", ["A"]);
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.writes).toEqual([]);
      }
    });
  });

  describe("what ends it", () => {
    const answeredBy = async (c: { number: number }, who: Who) => {
      for (let i = 0; i < 2; i++) {
        w.sent.length = 0;
        await w.write(c, `mensagem ${i}`);
        await w.settle();
        expect(w.answers(c.number)).toEqual([who]);
      }
    };
    for (const holder of [botOf("B"), botOf("A"), NOBODY])
      describe(`held by ${holder.id ?? "nobody"}`, () => {
        const open = async () => {
          const c = await w.conversation(holder);
          await w.handOver(c, "A", "B");
          return c;
        };
        test("resolved and back", async () => {
          const c = await open();
          await w.move(c, { status: "resolved" });
          await w.move(c, { status: "pending" });
          await answeredBy(c, "A");
        });
        test("a person had it", async () => {
          const c = await open();
          await w.move(c, { status: "open", holder: PERSON });
          await w.move(c, { status: "pending", holder: NOBODY });
          await answeredBy(c, "A");
        });
        test("it moved to another inbox", async () => {
          const c = await open();
          await w.move(c, { inbox: "Y" }, ["C"]);
          await answeredBy(c, "C");
        });
        test("the inbox changed agents", async () => {
          const c = await open();
          await bindInbox(
            w.ctx,
            w.inbox.X,
            w.agent.C,
            { makeClient: w.makeClient as never },
            appDb,
          );
          await w.settle();
          await answeredBy(c, "C");
        });
        test("B gives it back, or hands it on", async () => {
          const back = await open();
          expect(await w.handOver(back, "B", "A")).toMatchObject({ ok: true });
          await answeredBy(back, "A");
          const on = await open();
          expect(await w.handOver(on, "B", "C")).toMatchObject({ ok: true });
          await answeredBy(on, "C");
        });
        for (const [name, stop] of [
          [
            "off",
            () => updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb),
          ],
          [
            "watching",
            () => updateAgent(w.ctx, w.agent.B, { mode: "monitoring" }, appDb),
          ],
          ["deleted", () => deleteAgent(w.ctx, w.agent.B, appDb)],
          [
            "off, by SQL",
            () =>
              suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id = ${w.agent.B}`,
          ],
          [
            "deleted, by SQL",
            () => suDb.$executeRaw`DELETE FROM agents WHERE id = ${w.agent.B}`,
          ],
        ] as const)
          test(`B is ${name}`, async () => {
            const c = await open();
            await stop();
            await w.settle();
            await answeredBy(c, "A");
            if (name === "off") {
              await updateAgent(w.ctx, w.agent.B, { enabled: true }, appDb);
              await w.settle();
              await answeredBy(c, "A");
            }
          });
      });
  });

  describe("the message left behind", () => {
    for (const on of [true, false])
      for (const closing of [true, false])
        test(`B answers it once, A ${closing ? "said goodbye" : "said nothing"}, debounce ${on ? "on" : "off"}`, async () => {
          await debounce("B", on);
          await debounce("A", on);
          const { c } = await handedWith(NOBODY, { closing });
          await w.settle();
          expect(w.answers(c.number)).toEqual(closing ? ["A", "B"] : ["B"]);
          expect(w.cw.at(c.number).status).toBe("pending");
          expect(w.cw.notes).toEqual([]);
          await w.write(c, "obrigado");
          await w.settle();
          expect(w.answers(c.number)).toEqual(
            closing ? ["A", "B", "B"] : ["B", "B"],
          );
        });

    for (const route of ["A", "B"] as const)
      test(`delivered again on ${route}'s route, before and after B`, async () => {
        const { c, m1 } = await owedToB();
        await w.deliver(c, { message: m1 }, [route]);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        await w.deliver(c, { message: m1 }, [route]);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

    test("A off, or A's turn failing after it, takes nothing from B", async () => {
      const { c } = await owedToB();
      await updateAgent(w.ctx, w.agent.A, { enabled: false }, appDb);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      await updateAgent(w.ctx, w.agent.A, { enabled: true }, appDb);
      const { c: other } = await handedWith();
      w.says((who) => {
        if (who === "A") throw new Error("the provider is down");
        return null;
      });
      await w.settle();
      expect(w.answers(other.number)).toEqual(["B"]);
      expect(w.cw.at(other.number).status).toBe("pending");
    });

    test("answered with the one that arrives meanwhile, in one turn", async () => {
      const { c } = await owedToB();
      await w.write(c, "E aceita boleto?");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      const seen = w.asked.at(-1)?.text ?? "";
      expect(seen).toContain("Qual o preço do plano anual?");
      expect(seen).toContain("E aceita boleto?");
    });

    test("handed on before B answered: only the last one does", async () => {
      const { c, m1 } = await owedToB();
      expect(await w.handOver(c, "B", "C", [m1])).toMatchObject({ ok: true });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["C"]);
      const back = await owedToB();
      expect(await w.handOver(back.c, "B", "A", [back.m1])).toMatchObject({
        ok: true,
      });
      await w.settle();
      expect(w.answers(back.c.number)).toEqual(["A"]);
    });

    test("B choosing silence closes it", async () => {
      const { c, m1 } = await owedToB(NOBODY, { closing: true });
      w.says(w.silence("B"));
      await w.settle();
      const calls = w.asked.length;
      w.says(null);
      await w.deliver(c, { message: m1 }, ["A"]);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(w.asked).toHaveLength(calls);
      expect(w.cw.at(c.number).status).toBe("pending");
      await w.write(c, "alô?");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "B"]);
    });

    for (const when of ["before B's turn", "during B's turn"])
      test(`a person taking it ${when} closes it`, async () => {
        const { c } = await owedToB();
        const take = () => w.move(c, { status: "open", holder: PERSON });
        if (when === "before B's turn") await take();
        else
          w.duringModel(async (who) => {
            w.duringModel(null);
            if (who === "B") await take();
          });
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.at(c.number)).toMatchObject({
          status: "open",
          assigneeId: 5,
        });
        await w.move(c, { status: "pending", holder: NOBODY });
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        await w.write(c, "alô?");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
      });

    for (const closing of [false, true])
      for (const holder of [botOf("B"), botOf("A"), NOBODY])
        describe(`B cannot answer when its turn comes, held by ${holder.id ?? "nobody"}, A ${closing ? "said goodbye" : "said nothing"}`, () => {
          const last: Who[] = closing ? ["A", "A"] : ["A"];
          for (const [name, stop] of [
            [
              "off",
              () => updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb),
            ],
            [
              "watching",
              () =>
                updateAgent(w.ctx, w.agent.B, { mode: "monitoring" }, appDb),
            ],
            ["deleted", () => deleteAgent(w.ctx, w.agent.B, appDb)],
            [
              "off, by SQL",
              () =>
                suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id = ${w.agent.B}`,
            ],
          ] as const)
            test(`${name}: A owes it`, async () => {
              const { c } = await owedToB(holder, { closing });
              await stop();
              await w.settle();
              expect(w.answers(c.number)).toEqual(last);
              expect(w.cw.at(c.number).status).toBe("pending");
            });
          test("off with its model running: A owes it", async () => {
            const { c } = await owedToB(holder, { closing });
            w.duringModel(async (who) => {
              if (who !== "B") return;
              w.duringModel(null);
              await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
            });
            await w.settle();
            expect(w.answers(c.number)).toEqual(last);
            expect(w.cw.at(c.number).status).toBe("pending");
          });
          for (const order of ["AB", "BA"] as const)
            test(`both off (${order}): the team gets it, once and for all`, async () => {
              const { c } = await owedToB(holder, { closing });
              for (const who of order)
                await updateAgent(
                  w.ctx,
                  w.agent[who as Who],
                  { enabled: false },
                  appDb,
                );
              await w.settle();
              expect(w.answers(c.number)).toEqual(closing ? ["A"] : []);
              expect(w.cw.at(c.number)).toMatchObject({
                status: "open",
                assigneeId: null,
              });
              for (const who of ["A", "B"] as const)
                await updateAgent(
                  w.ctx,
                  w.agent[who],
                  { enabled: true },
                  appDb,
                );
              await w.settle();
              expect(w.answers(c.number)).toEqual(closing ? ["A"] : []);
            });
          test("B off and A watching: the team gets it", async () => {
            const { c } = await owedToB(holder, { closing });
            await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
            await updateAgent(w.ctx, w.agent.A, { mode: "monitoring" }, appDb);
            await w.settle();
            expect(w.cw.at(c.number).status).toBe("open");
          });
        });
  });

  // Holds the turn at a point while something else happens outside it.
  function held() {
    const at = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    return {
      reached: at.promise,
      go: go.resolve,
      hold: async () => {
        at.resolve();
        await go.promise;
      },
    };
  }

  describe("races and restarts", () => {
    test("two handovers at once leave one open, and one answer", async () => {
      for (let i = 0; i < 15; i++) {
        const owing = i % 2 === 0;
        const c = await w.conversation();
        const m1 = owing
          ? w.say(c.number, {
              content: "oi",
              message_type: 0,
              sender: { id: 77, type: "contact" },
            })
          : null;
        const both = await Promise.all(
          (["B", "C"] as const).map((to) =>
            w.handOver(c, "A", to, m1 === null ? [] : [m1]),
          ),
        );
        expect(both.filter((r) => r.ok)).toHaveLength(1);
        const winner: Who = both[0]?.ok ? "B" : "C";
        expect(
          await suDb.conversationHandover.count({
            where: { conversationId: c.id, endedAt: null },
          }),
        ).toBe(1);
        await w.settle();
        expect(w.answers(c.number)).toEqual(owing ? [winner] : []);
        await w.write(c, "e agora?");
        await w.settle();
        expect(w.answers(c.number)).toEqual(
          owing ? [winner, winner] : [winner],
        );
      }
    });

    test("a second open handover is refused by the database", async () => {
      const c = await w.conversation();
      await w.handOver(c, "A", "B");
      const { handover } = await w.row(c.id);
      if (!handover) throw new Error("no handover");
      await suDb.conversationHandover
        .create({
          data: {
            tenantId: w.tenantId,
            conversationId: c.id,
            inboxId: handover.inboxId,
            fromAgentId: w.agent.A,
            toAgentId: w.agent.C,
          },
        })
        .then(
          () => {
            throw new Error("it was accepted");
          },
          (e: { code?: string }) => expect(e.code).toBe("P2002"),
        );
    });

    test("an ordinary reply of A in progress: one answer, whoever sends it", async () => {
      for (const when of ["model", "send"]) {
        const c = await w.conversation();
        const m1 = await w.write(c, "oi");
        const gate = held();
        if (when === "model")
          w.duringModel(async (who) => (who === "A" ? gate.hold() : undefined));
        else w.onSend(async (who) => (who === "A" ? gate.hold() : undefined));
        const turn = w.settle1();
        await gate.reached;
        expect(await w.handOver(c, "A", "B", [m1])).toMatchObject({ ok: true });
        gate.go();
        await turn;
        w.duringModel(null);
        w.onSend(null);
        await w.settle();
        expect(w.answers(c.number)).toEqual([when === "model" ? "B" : "A"]);
        await w.write(c, "e agora?");
        await w.settle();
        expect(w.answers(c.number).slice(1)).toEqual(["B"]);
        expect(w.cw.at(c.number).status).toBe("pending");
      }
    });

    test("asked from outside A's turn, a message A answered is not owed again, and one it was silent on is", async () => {
      const c = await w.conversation();
      const m1 = await w.write(c, "oi");
      await w.settle();
      expect(await w.handOver(c, "A", "B", [m1])).toMatchObject({ owed: [] });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);

      // One B took over from A and answered, handed on by somebody else.
      const { c: second, m1: owed } = await owedToB();
      await w.settle();
      expect(await w.handOver(second, "B", "C", [owed])).toMatchObject({
        owed: [],
      });
      await w.settle();
      expect(w.answers(second.number)).toEqual(["B"]);

      const quiet = await w.conversation();
      w.says(w.silence("A"));
      const m2 = await w.write(quiet, "ok");
      await w.settle();
      w.says(null);
      expect(await w.handOver(quiet, "A", "B", [m2])).toMatchObject({
        owed: [m2],
      });
      await w.settle();
      expect(w.answers(quiet.number)).toEqual(["B"]);
    });

    test("asked from outside A's turn, what the customer wrote after A's answer is still owed", async () => {
      const c = await w.conversation();
      const m1 = await w.write(c, "oi");
      await w.settle();
      const m2 = await w.write(c, "e o preço?");
      expect(await w.handOver(c, "A", "B", [m1, m2])).toMatchObject({
        owed: [m2],
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "B"]);
    });

    for (const moved of [true, false])
      test(`B looked something up and its job's deadline came${moved ? ", the conversation in C's inbox by then" : ""}: one answer`, async () => {
        const { c } = await owedToB();
        const tool = await suDb.toolDefinition.create({
          data: {
            tenantId: w.tenantId,
            name: "consulta",
            label: "Consulta",
            method: "GET",
            urlTemplate: outboundUrl("/v1/consulta"),
            allowedHosts: [new URL(outboundUrl()).hostname],
          },
        });
        await suDb.agentToolSelection.create({
          data: {
            tenantId: w.tenantId,
            agentId: w.agent.B,
            source: "HTTP",
            toolDefinitionId: tool.id,
            enabledTools: [],
            knowledgeBaseIds: [],
          },
        });
        const fetched = spyOn(globalThis, "fetch").mockImplementation(
          (async () => Response.json({ ok: true })) as never,
        );
        const deadline = new AbortController();
        let step = 0;
        w.says((who) =>
          who === "B" && step === 1
            ? new AIMessage({
                content: "",
                tool_calls: [{ name: "consulta", args: {}, id: "look" }],
              })
            : null,
        );
        w.duringModel(async (who) => {
          if (who !== "B") return;
          step += 1;
          if (step !== 2) return;
          if (moved) await w.move(c, { inbox: "Y" });
          deadline.abort();
        });
        try {
          await w.settle1(deadline.signal);
          expect(fetched).toHaveBeenCalledTimes(1);
          expect(w.answers(c.number)).toEqual([]);
          await w.settle();
          expect(w.answers(c.number)).toEqual([moved ? "C" : "B"]);
          expect(w.cw.at(c.number).status).toBe("pending");
        } finally {
          fetched.mockRestore();
          await suDb.toolDefinition.delete({ where: { id: tool.id } });
        }
      });

    for (const quiet of [false, true])
      test(`moved to C's inbox while B's model runs, B ${quiet ? "choosing silence" : "answering"}: C answers`, async () => {
        const { c } = await owedToB();
        if (quiet) w.says(w.silence("B"));
        w.duringModel(async (who) => {
          if (who !== "B") return;
          w.duringModel(null);
          await w.move(c, { inbox: "Y" });
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["C"]);
        expect(w.cw.at(c.number).status).toBe("pending");
      });

    test("moved to C's inbox while B's flush reads the conversation: C answers", async () => {
      const { c } = await owedToB();
      w.duringReading(async () => {
        w.duringReading(null);
        await w.move(c, { inbox: "Y" });
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["C"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("moved to an inbox with no agent while B's model runs: the team gets it", async () => {
      const { c } = await owedToB();
      await suDb.inbox.update({
        where: { id: w.inbox.Y },
        data: { agentId: null },
      });
      w.duringModel(async (who) => {
        if (who !== "B") return;
        w.duringModel(null);
        await w.move(c, { inbox: "Y" });
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("open");
    });

    // A turn of A that calls these tools and then says this, handing the conversation over at the model's
    // first call, before any of them runs.
    const handsOverThen = (
      c: { number: number; id: bigint },
      calls: Array<{ name: string; args: object }>,
      last: string,
    ) => {
      let step = 0;
      w.says((who) => {
        if (who !== "A") return null;
        const call = calls[step++];
        return call
          ? new AIMessage({
              content: "",
              tool_calls: [{ ...call, id: `t${step}` }],
            })
          : new AIMessage(last);
      });
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        const m = Number(w.page(c.number).at(-1)?.id);
        expect(await w.handOver(c, "A", "B", [m])).toMatchObject({ owed: [m] });
      });
    };

    test("A's turn asks to close it as well: it stays open for B", async () => {
      const c = await w.conversation();
      handsOverThen(
        c,
        [{ name: "resolve_conversation", args: {} }],
        "Vou passar para o B.",
      );
      await w.write(c, "Qual o preço?");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "B"]);
      expect(w.cw.writes.filter((x) => x.id === c.number)).toEqual([]);
    });

    test("A asked to close it, and somebody else handed it over before its last line: it stays open for B", async () => {
      const c = await w.conversation();
      const outside = AsyncLocalStorage.snapshot();
      let step = 0;
      w.says((who) =>
        who !== "A"
          ? null
          : step++ === 0
            ? new AIMessage({
                content: "",
                tool_calls: [
                  { name: "resolve_conversation", args: {}, id: "r" },
                ],
              })
            : new AIMessage("Tudo certo."),
      );
      w.onSend(async (who) => {
        if (who !== "A") return;
        w.onSend(null);
        // From outside the turn, as another process would.
        await outside(() => w.handOver(c, "A", "B"));
      });
      await w.write(c, "obrigado");
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("pending");
      expect((await w.row(c.id)).handover?.endedAt).toBeNull();
    });

    for (const again of [false, true])
      test(`B asked to close it, and somebody else gave it back before its last line${again ? ", the inbox being B's by then" : ""}: ${again ? "it closes" : "it stays open for A"}`, async () => {
        const c = await w.conversation();
        await w.handOver(c, "A", "B");
        const outside = AsyncLocalStorage.snapshot();
        let step = 0;
        w.says((who) =>
          who !== "B"
            ? null
            : step++ === 0
              ? new AIMessage({
                  content: "",
                  tool_calls: [
                    { name: "resolve_conversation", args: {}, id: "r" },
                  ],
                })
              : new AIMessage("Tudo certo."),
        );
        w.onSend(async (who) => {
          if (who !== "B") return;
          w.onSend(null);
          await outside(() => w.handOver(c, "B", "A"));
          if (again)
            await suDb.inbox.update({
              where: { id: w.inbox.X },
              data: { agentId: w.agent.B },
            });
        });
        await w.write(c, "obrigado");
        await w.settle();
        expect((await w.row(c.id)).handover?.endReason).toBe("RETURNED");
        expect(w.cw.at(c.number).status).toBe(again ? "resolved" : "pending");
      });

    test("A's direct turn failing after it: the team is not called, and B answers", async () => {
      const { c, m1 } = await owedToB();
      const failed = (aboutMessageId: number) =>
        announceFailedTurn({
          tenantId: w.tenantId,
          instanceId: w.instanceId,
          chatwootConversationId: c.number,
          assess: async () => ({ path: "direct", fence: "clear" }),
          aboutMessageId,
          error: new Error("the provider is down"),
          base: appDb,
          deps: { makeClient: w.makeClient as never },
        });
      expect(await failed(m1)).toBe("not-lost");
      await w.settle();
      expect(await failed(m1)).toBe("not-lost");
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      // One no handover left is announced as ever.
      expect(await failed(m1 + 1)).not.toBe("not-lost");
      expect(w.cw.at(c.number).status).toBe("open");
    });

    for (const another of [false, true])
      test(`the owed message is not on the last page any more${another ? ", and another came" : ""}: B still answers it`, async () => {
        const { c, m1 } = await owedToB();
        for (let i = 0; i < 25; i++)
          w.say(c.number, {
            content: `aviso ${i}`,
            message_type: 1,
            sender: { id: BOT.A, type: "agent_bot" },
            content_attributes: { fazer_ai_send_id: `engine:${i}` },
          });
        await suDb.conversation.update({
          where: { id: c.id },
          data: { lastHandledMessageId: m1 },
        });
        if (another) await w.write(c, "E aceita boleto?");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(w.asked.at(-1)?.text).toContain("Qual o preço do plano anual?");
      });

    for (const [when, shut] of [
      ["", false],
      [", with B's schedule closed", true],
    ] as const)
      test(`a person answered without taking the conversation${when}: nothing is owed, and the team is not called`, async () => {
        const { c } = await owedToB();
        w.say(c.number, {
          content: "Custa 100 reais.",
          message_type: 1,
          sender: { id: 5, type: "user" },
        });
        if (shut)
          await suDb.agent.update({
            where: { id: w.agent.B },
            data: { mode: "test" },
          });
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(
          (await w.row(c.id)).handoverMessages.map((m) => m.state),
        ).toEqual(["SETTLED"]);
      });

    test("delivered again while B's model runs", async () => {
      const { c, m1 } = await owedToB();
      const gate = held();
      w.duringModel(async (who) => (who === "B" ? gate.hold() : undefined));
      const turn = w.settle1();
      await gate.reached;
      await w.deliver(c, { message: m1 }, ["A"]);
      gate.go();
      await turn;
      w.duringModel(null);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    for (const on of [true, false])
      test(`a message arriving while B's model runs, debounce ${on ? "on" : "off"}`, async () => {
        await debounce("B", on);
        const { c } = await owedToB();
        const gate = held();
        let first = true;
        w.duringModel(async (who) => {
          if (who !== "B" || !first) return;
          first = false;
          await gate.hold();
        });
        const turn = w.settle1();
        await gate.reached;
        const second = w.write(c, "E aceita boleto?");
        gate.go();
        await Promise.all([turn, second]);
        await w.settle();
        const answers = w.answers(c.number);
        expect(answers.length === 1 || answers.length === 2).toBe(true);
        expect(new Set(answers)).toEqual(new Set(["B"]));
        const seen = w.asked.at(-1)?.text ?? "";
        expect(seen).toContain("Qual o preço do plano anual?");
        expect(seen).toContain("E aceita boleto?");
      });

    describe("the process died answering", () => {
      const died = async (at = new Date(Date.now() - 3 * 60_000)) => {
        const { c, m1 } = await owedToB();
        return { c, m1, reply: await claimedByTheDead(c.id, m1, at) };
      };
      const claimedByTheDead = async (
        conversationId: bigint,
        messageId: number,
        at = new Date(Date.now() - 3 * 60_000),
      ) => {
        const reply = crypto.randomUUID();
        await suDb.handoverMessage.updateMany({
          where: { conversationId, messageId },
          data: {
            state: "CLAIMED",
            claimedAt: at,
            claimedBy: crypto.randomUUID(),
            claimedReply: reply,
            claimedAfterMessageId: messageId,
          },
        });
        return reply;
      };
      const states = async (id: bigint) =>
        (await w.row(id)).handoverMessages.map((m) => m.state);
      const botSays = (number: number, sendId: string | null) =>
        w.say(number, {
          content: "resposta de B",
          message_type: 1,
          sender: { id: BOT.B, type: "agent_bot" },
          content_attributes:
            sendId === null ? {} : { fazer_ai_send_id: sendId },
        });

      test("a message with the reply's name is the reply, wherever it is on the page", async () => {
        for (const later of [0, 25]) {
          const { c, reply } = await died();
          botSays(c.number, replySendId(newReplyKey(reply)));
          for (let i = 0; i < later; i++) botSays(c.number, `engine:${i}`);
          await w.settle();
          expect(w.answers(c.number)).toEqual([]);
          expect(await states(c.id)).toEqual(["SETTLED"]);
          await w.write(c, "obrigado");
          await w.settle();
          expect(w.answers(c.number)).toEqual(["B"]);
        }
      });

      test("without one, nothing left: the message is owed again, and another message of the bot is not the reply", async () => {
        const { c } = await died();
        botSays(c.number, "engine:1");
        botSays(c.number, replySendId(newReplyKey(crypto.randomUUID())));
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(await states(c.id)).toEqual(["SETTLED"]);
      });

      test("a claim just taken is waited for, since its request can still land", async () => {
        const { c } = await died(new Date());
        await w.settle1();
        expect(w.answers(c.number)).toEqual([]);
        expect(await states(c.id)).toEqual(["CLAIMED"]);
        await suDb.$executeRaw`
          UPDATE handover_messages SET claimed_at = claimed_at - interval '3 minutes'
           WHERE conversation_id = ${c.id}`;
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

      test("a claim just taken is waited for, however long the burst already waited", async () => {
        const { c } = await died(new Date());
        await w.write(c, "E aceita boleto?");
        const [job] = await suDb.schedulerJob.findMany({
          where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
        });
        await suDb.schedulerJob.update({
          where: { id: job?.id },
          data: {
            payload: {
              ...(job?.payload as object),
              burstStartedAt: Date.now() - 6 * 60_000,
            },
          },
        });
        expect(await w.settle1()).toBe(true);
        expect(w.answers(c.number)).toEqual([]);
        expect(await states(c.id)).toEqual(["CLAIMED"]);
        await suDb.$executeRaw`
          UPDATE handover_messages SET claimed_at = claimed_at - interval '3 minutes'
           WHERE conversation_id = ${c.id}`;
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

      test("claimed by somebody else while the flush reads, who then dies: it is looked at again", async () => {
        const { c, m1 } = await owedToB();
        const [job] = await suDb.schedulerJob.findMany({
          where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
        });
        await suDb.schedulerJob.update({
          where: { id: job?.id },
          data: {
            payload: {
              ...(job?.payload as object),
              burstStartedAt: Date.now() - 6 * 60_000,
            },
          },
        });
        w.duringReading(async () => {
          w.duringReading(null);
          await claimedByTheDead(c.id, m1);
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

      test("the month's ceiling reached since: the customer is told, and the team gets it", async () => {
        const { c } = await died();
        const { settings } = await suDb.tenant.findUniqueOrThrow({
          where: { id: w.tenantId },
        });
        await suDb.tenant.update({
          where: { id: w.tenantId },
          data: {
            settings: {
              ...(settings as object),
              spendCeiling: {
                enabled: true,
                monthlyInboxUsd: 1,
                overCeilingMessage: "LIMITE",
              },
            },
          },
        });
        const today = new Date();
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
          await w.settle();
          expect(
            w.sent.filter((s) => s.conv === c.number).map((s) => s.content),
          ).toEqual(["LIMITE"]);
          expect(w.cw.at(c.number).status).toBe("open");
        } finally {
          await suDb.spendCostSnapshot.deleteMany({
            where: { tenantId: w.tenantId },
          });
          await suDb.tenant.update({
            where: { id: w.tenantId },
            data: { settings: settings as object },
          });
        }
      });

      test("Chatwoot does not answer the check: it is asked again, and no answer goes out meanwhile", async () => {
        const { c, reply } = await died();
        botSays(c.number, replySendId(newReplyKey(reply)));
        w.breakReads(c.number, true);
        await w.settle1();
        expect(w.answers(c.number)).toEqual([]);
        expect(await states(c.id)).toEqual(["CLAIMED"]);
        w.breakReads(c.number, false);
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(await states(c.id)).toEqual(["SETTLED"]);
        expect(w.cw.at(c.number).status).toBe("pending");
      });

      test("the check never tells: the team gets the conversation, and nobody answers", async () => {
        const { c } = await died();
        botSays(c.number, null);
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.at(c.number).status).toBe("open");
        expect(await states(c.id)).toEqual(["SETTLED"]);
      });

      test("one that named no reply never tells either: the team gets the conversation", async () => {
        const { c } = await died();
        await suDb.handoverMessage.updateMany({
          where: { conversationId: c.id },
          data: { claimedReply: null },
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.at(c.number).status).toBe("open");
      });

      test("a message of a bot from before the claim, with no name, leaves no doubt", async () => {
        const c = await w.conversation();
        w.say(c.number, {
          content: "de antes",
          message_type: 1,
          sender: { id: BOT.A, type: "agent_bot" },
          content_attributes: {},
        });
        const id = w.say(c.number, {
          content: "oi",
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
        await w.handOver(c, "A", "B", [id]);
        await claimedByTheDead(c.id, id);
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(await states(c.id)).toEqual(["SETTLED"]);
        expect(w.answers(c.number).at(-1)).toBe("B");
      });

      for (const [found, answers, status] of [
        ["with the reply there", [], "pending"],
        ["with no trace of it", ["C"], "pending"],
        ["with a message that may be it", [], "open"],
      ] as const)
        test(`moved to C's inbox since, ${found}: ${status === "open" ? "the team gets it" : answers.length ? "C answers" : "C does not answer it again"}`, async () => {
          const { c, reply } = await died();
          if (found === "with the reply there")
            botSays(c.number, replySendId(newReplyKey(reply)));
          if (found === "with a message that may be it")
            botSays(c.number, null);
          await w.move(c, { inbox: "Y" });
          await w.settle();
          expect(w.answers(c.number)).toEqual([...answers]);
          expect(w.cw.at(c.number).status).toBe(status);
        });

      // B's process claimed the owed message and two later ones for one reply.
      const claimedTogether = async () => {
        const { c, m1 } = await owedToB();
        const m2 = await w.write(c, "Tem desconto à vista?");
        const m3 = await w.write(c, "E aceita boleto?");
        const row = await w.row(c.id);
        const reply = crypto.randomUUID();
        expect(
          await claimReplyBurst({
            tenantId: w.tenantId,
            conversationDbId: c.id,
            toMessageId: m2,
            maxHandledAllowed: null,
            messageIds: [m1, m2],
            alsoAnswers: [m3],
            initiatedBy: "automatic",
            as: { agentId: w.agent.B, handoverId: row.handoverId },
            reply,
            newestSeen: m3,
            base: appDb,
          }),
        ).toMatchObject({ won: true, alsoClaimed: [m3] });
        await suDb.handoverMessage.updateMany({
          where: { conversationId: c.id },
          data: {
            claimedAt: new Date(Date.now() - 3 * 60_000),
            claimedBy: crypto.randomUUID(),
          },
        });
        return { c, reply };
      };
      const ALL_THREE = ["plano anual", "desconto", "boleto"];

      for (const landed of [true, false])
        test(`of a reply to the owed message and two later ones, ${landed ? "sent: none is answered again" : "never sent: all are answered, in one"}`, async () => {
          const { c, reply } = await claimedTogether();
          if (landed) botSays(c.number, replySendId(newReplyKey(reply)));
          await w.settle();
          expect(w.answers(c.number)).toEqual(landed ? [] : ["B"]);
          expect(await states(c.id)).toEqual(["SETTLED", "SETTLED", "SETTLED"]);
          if (landed) return;
          for (const text of ALL_THREE)
            expect(w.asked.at(-1)?.text).toContain(text);
        });

      // With nobody to answer no turn comes, and what the process left is decided all the same.
      const breakKey = (who: Who) =>
        suDb.agent.update({
          where: { id: w.agent[who] },
          data: { modelConfig: { provider: "openai", model: "gpt-4o-mini" } },
        });
      const watching = (who: Who) =>
        updateAgent(w.ctx, w.agent[who], { mode: "monitoring" }, appDb);
      const off = (who: Who) =>
        updateAgent(w.ctx, w.agent[who], { enabled: false }, appDb);
      const NOBODY_LEFT: Record<string, (c: { number: number }) => unknown> = {
        "B off, and A only watching": async () => {
          await off("B");
          await watching("A");
        },
        "B off, and A unable to run": async () => {
          await off("B");
          await breakKey("A");
        },
        "B and A unable to run": async () => {
          await breakKey("B");
          await breakKey("A");
        },
        "in an inbox with no agent": async (c) => {
          await suDb.inbox.update({
            where: { id: w.inbox.Y },
            data: { agentId: null },
          });
          await w.move(c, { inbox: "Y" });
        },
      };
      for (const [name, leaves] of Object.entries(NOBODY_LEFT)) {
        for (const found of ["the reply", "no trace", "one that may be it"])
          test(`${name}, ${found} there: ${found === "the reply" ? "it is over" : "the team gets it"}`, async () => {
            const { c, reply } = await died();
            if (found === "the reply")
              botSays(c.number, replySendId(newReplyKey(reply)));
            if (found === "one that may be it") botSays(c.number, null);
            await leaves(c);
            await w.settle();
            expect(w.answers(c.number)).toEqual([]);
            expect(await states(c.id)).toEqual(["SETTLED"]);
            expect(w.cw.at(c.number).status).toBe(
              found === "the reply" ? "pending" : "open",
            );
          });
        test(`${name}, the claim just taken: it is waited for`, async () => {
          const { c } = await died(new Date());
          await leaves(c);
          for (let i = 0; i < 4; i++) await w.settle1();
          expect(w.cw.at(c.number).status).toBe("pending");
          expect(await states(c.id)).toEqual(["CLAIMED"]);
          await suDb.$executeRaw`
            UPDATE handover_messages SET claimed_at = claimed_at - interval '3 minutes'
             WHERE conversation_id = ${c.id}`;
          await w.settle();
          expect(w.cw.at(c.number).status).toBe("open");
          expect(w.answers(c.number)).toEqual([]);
        });
      }

      test("one that is not owed, claimed alone: the team gets it, as in a conversation never handed over", async () => {
        const claimed = async (passed: boolean) => {
          const c = await w.conversation();
          if (passed) await w.handOver(c, "A", "B");
          const id = await w.write(c, "Tem desconto à vista?");
          const { handoverId } = await w.row(c.id);
          expect(
            await claimReplyBurst({
              tenantId: w.tenantId,
              conversationDbId: c.id,
              toMessageId: id,
              maxHandledAllowed: null,
              messageIds: [id],
              alsoAnswers: [],
              initiatedBy: "automatic",
              as: { agentId: w.agent[passed ? "B" : "A"], handoverId },
              reply: crypto.randomUUID(),
              newestSeen: id,
              base: appDb,
            }),
          ).toMatchObject({ won: true });
          await suDb.$executeRaw`
            UPDATE message_reply_claims SET created_at = created_at - interval '10 minutes'
             WHERE conversation_id = ${c.id}`;
          await w.settle();
          expect(await states(c.id)).toEqual([]);
          return [w.answers(c.number), w.cw.at(c.number).status];
        };
        const never = await claimed(false);
        expect(never).toEqual([[], "open"]);
        expect(await claimed(true)).toEqual(never);
      });

      // The same three, with B no longer there to answer them.
      const B_LEFT: Record<string, () => Promise<unknown>> = {
        "B off": () => off("B"),
        "B only watching": () => watching("B"),
        "B unable to run": () => breakKey("B"),
      };
      for (const [name, leaves] of Object.entries(B_LEFT))
        for (const landed of [true, false])
          test(`the owed message and two later ones, ${name}, the reply ${landed ? "there: nobody answers again" : "never sent: A answers all, in one"}`, async () => {
            const { c, reply } = await claimedTogether();
            if (landed) botSays(c.number, replySendId(newReplyKey(reply)));
            await leaves();
            await w.settle();
            expect(w.answers(c.number)).toEqual(landed ? [] : ["A"]);
            expect(w.cw.at(c.number).status).toBe("pending");
            expect(await states(c.id)).not.toContain("CLAIMED");
            if (landed) return;
            for (const text of ALL_THREE)
              expect(w.asked.at(-1)?.text).toContain(text);
          });
      for (const [name, leaves] of Object.entries(NOBODY_LEFT))
        test(`the owed message and two later ones, ${name}: the team gets it, once`, async () => {
          const { c } = await claimedTogether();
          await leaves(c);
          await w.settle();
          expect(w.answers(c.number)).toEqual([]);
          expect(w.cw.at(c.number).status).toBe("open");
          expect(await states(c.id)).toEqual(["SETTLED", "SETTLED", "SETTLED"]);
        });

      for (const alive of [true, false])
        test(`nobody left, a turn on the thread and the process that claimed it ${alive ? "alive: it is waited for, however long" : "dead: the team gets it"}`, async () => {
          const { c } = await died();
          const { claimedBy } = await suDb.handoverMessage.findFirstOrThrow({
            where: { conversationId: c.id },
          });
          if (alive)
            await suDb.processLease.create({ data: { id: String(claimedBy) } });
          const thread = resolveGraphThreadId(
            w.tenantId,
            w.instanceId,
            c.number,
            410_000 + c.number,
          );
          await NOBODY_LEFT["in an inbox with no agent"]?.(c);
          markTurnInFlight(thread);
          try {
            for (let i = 0; i < 4; i++) await w.settle1();
            expect(w.cw.at(c.number).status).toBe(alive ? "pending" : "open");
          } finally {
            clearTurnInFlight(thread);
            await suDb.processLease.deleteMany({
              where: { id: String(claimedBy) },
            });
          }
          await w.settle();
          expect(w.cw.at(c.number).status).toBe("open");
          expect(w.answers(c.number)).toEqual([]);
        });

      test("nobody left, the reply there, and the customer wrote since: the team gets that one", async () => {
        const { c, reply } = await died();
        botSays(c.number, replySendId(newReplyKey(reply)));
        await breakKey("B");
        await breakKey("A");
        await w.write(c, "E aceita boleto?");
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.cw.at(c.number).status).toBe("open");
      });

      test("moved to C's inbox while B's reply is being sent: B's is the one answer", async () => {
        const { c } = await owedToB();
        w.onSend(async (who) => {
          if (who !== "B") return;
          w.onSend(null);
          await w.move(c, { inbox: "Y" });
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(w.cw.at(c.number).status).toBe("pending");
      });

      test("every message of the reply carries the name", async () => {
        const { c, m1 } = await owedToB();
        await w.settle();
        const row = await suDb.handoverMessage.findFirstOrThrow({
          where: { conversationId: c.id, messageId: m1 },
        });
        expect(row.claimedReply).not.toBeNull();
        const sent = w.page(c.number).filter((m) => m.message_type === 1);
        expect(sent.length).toBeGreaterThan(0);
        for (const m of sent)
          expect(
            claimOfReply(m.content_attributes?.fazer_ai_send_id as string),
          ).toBe(row.claimedReply);
      });
    });

    test("B hands it on in its own turn, and a chain ends in one answer", async () => {
      const { c, m1 } = await owedToB();
      w.duringModel(async (who) => {
        if (who !== "B") return;
        w.duringModel(null);
        await w.handOver(c, "B", "C", [m1]);
      });
      w.says(w.silence("B"));
      await w.settle();
      expect(w.answers(c.number)).toEqual(["C"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      const chain = await owedToB();
      await w.handOver(chain.c, "B", "C", [chain.m1]);
      await w.handOver(chain.c, "C", "B", [chain.m1]);
      await w.settle();
      expect(w.answers(chain.c.number)).toEqual(["B"]);
    });

    test("B off and on again before anybody asks", async () => {
      const { c } = await owedToB();
      for (const enabled of [false, true])
        await updateAgent(w.ctx, w.agent.B, { enabled }, appDb);
      await w.settle();
      expect(w.answers(c.number)).toHaveLength(1);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("the lost-message check takes nothing from B", async () => {
      const { c } = await owedToB();
      for (const m of w.cw.messages.get(c.number) ?? [])
        m.created_at = Math.floor(Date.now() / 1000) - 15 * 60;
      await w.reconcile();
      await w.settle();
      await w.reconcile();
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });
  });

  describe("what the conversation keeps while B has it", () => {
    // B's first step writes a note, and the next one runs `after` before the model answers.
    const actsThen = (who: Who, after: () => Promise<void>) => {
      let step = 0;
      w.says((w2) =>
        w2 === who && step === 1
          ? new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "private_note",
                  args: { content: "anotado" },
                  id: `n${who}`,
                },
              ],
            })
          : null,
      );
      w.duringModel(async (w2) => {
        if (w2 !== who) return;
        if (step++ === 0) return;
        w.duringModel(null);
        await after();
      });
    };

    // From here on, that agent's model is down.
    const failing = (who: Who) =>
      w.says((w2) => {
        if (w2 === who) throw new Error("the provider is down");
        return null;
      });

    test("B is asked at once, whatever it waits for an ordinary message", async () => {
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: { settings: { debounce: { enabled: true, windowSeconds: 60 } } },
      });
      const c = await w.conversation();
      const id = w.say(c.number, {
        content: "oi",
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      await w.handOver(c, "A", "B", [id]);
      const job = await suDb.schedulerJob.findFirstOrThrow({
        where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
      });
      expect(job.runAt.getTime()).toBeLessThan(Date.now() + 2_000);
    });

    test("A's turn acted, handed it over and failed: B answers, and the team is not called", async () => {
      const c = await w.conversation();
      actsThen("A", async () => {
        const m = Number(w.page(c.number).at(-1)?.id);
        expect(await w.handOver(c, "A", "B", [m])).toMatchObject({ owed: [m] });
        failing("A");
      });
      await w.write(c, "oi");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      expect((await w.row(c.id)).cutAfterAction).toBe(false);
    });

    test("B's turn acted and failed while the inbox is being gone over: its own retry answers", async () => {
      const c = await w.conversation(botOf("B"));
      await w.handOver(c, "A", "B");
      actsThen("B", async () => {
        await updateAgent(w.ctx, w.agent.A, { enabled: false }, appDb);
        failing("B");
      });
      await w.write(c, "oi");
      await w.settle1();
      expect(w.answers(c.number)).toEqual([]);
      w.says(null);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("A says its last line with the conversation already on B's bot", async () => {
      const c = await w.conversation(botOf("A"));
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        const m = Number(w.page(c.number).at(-1)?.id);
        await w.handOver(c, "A", "B", [m]);
        await w.move(c, { holder: botOf("B") }, ["A", "B"]);
      });
      w.says((who) => (who === "A" ? new AIMessage("Vou passar.") : null));
      await w.write(c, "oi");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A", "B"]);
    });

    test("A watching is not told of B's message as a watcher", async () => {
      for (const holder of [NOBODY, botOf("A")]) {
        const c = await w.conversation(holder);
        await w.handOver(c, "A", "B");
        await suDb.agent.update({
          where: { id: w.agent.A },
          data: { mode: "monitoring" },
        });
        await w.write(c, "oi", ["A"]);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      }
    });

    test("with both routes, the second one finds the first at it and asks no model", async () => {
      await debounce("B", false);
      const c = await w.conversation(botOf("B"));
      await w.handOver(c, "A", "B");
      let twice: Promise<void> | null = null;
      w.duringModel(async () => {
        w.duringModel(null);
        const message = Number(w.page(c.number).at(-1)?.id);
        twice = w.deliver(c, { message }, ["B"]);
        // It settles without this turn, or this turn never ends.
        await twice;
      });
      await w.write(c, "oi", ["A"]);
      await twice;
      await w.settle();
      expect(w.asked.filter((a) => a.who === "B")).toHaveLength(1);
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    describe("the pass over A's inbox leaves it alone", () => {
      // B's job is running for longer than the pass waits.
      const slow = async (holder = NOBODY) => {
        const c = await w.conversation(holder);
        await w.handOver(c, "A", "B");
        await w.write(c, "oi");
        await suDb.schedulerJob.updateMany({
          where: { tenantId: w.tenantId, kind: "DEBOUNCE" },
          data: { status: "CLAIMED" },
        });
        return c;
      };

      test("also past the ten minutes an answer may take", async () => {
        const c = await slow();
        await updateAgent(w.ctx, w.agent.A, { enabled: false }, appDb);
        await updateAgent(w.ctx, w.agent.A, { enabled: true }, appDb);
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("pending");
        expect(w.answers(c.number)).toEqual([]);
      });

      test("the console does not count it among the ones A leaves", async () => {
        await slow();
        const own = await w.conversation();
        await w.write(own, "oi");
        expect(await previewAgentStop(w.ctx, w.agent.A, appDb)).toMatchObject({
          count: 1,
          goesTo: "team",
        });
        await suDb.agent.update({
          where: { id: w.agent.A },
          data: { mode: "monitoring" },
        });
        await w.handOver(own, "A", "B");
        expect(
          await previewInboxChange(w.ctx, w.inbox.X, w.agent.A, appDb),
        ).toMatchObject({ count: 0 });
      });

      test("the console counts it once when the inbox changes to an agent that only watches", async () => {
        const c = await slow();
        const { lastInboundMessageId, lastHandledMessageId } =
          await suDb.conversation.findUniqueOrThrow({ where: { id: c.id } });
        expect(lastInboundMessageId).not.toBeNull();
        expect(lastHandledMessageId ?? 0).toBeLessThan(
          lastInboundMessageId as number,
        );
        await suDb.conversation.update({
          where: { id: c.id },
          data: { lastInboundAt: new Date(Date.now() - 60_000) },
        });
        await suDb.agent.update({
          where: { id: w.agent.C },
          data: { mode: "monitoring" },
        });
        expect(
          await previewInboxChange(w.ctx, w.inbox.X, w.agent.C, appDb),
        ).toMatchObject({ count: 1 });
      });

      test("asked about it by name, it moves nothing whichever bot of ours has it", async () => {
        for (const holder of [botOf("A"), botOf("B"), NOBODY]) {
          const c = await slow(holder);
          const before = { ...w.cw.at(c.number) };
          await releaseHeldConversation({
            tenantId: w.tenantId,
            conversationDbId: c.id,
            base: appDb,
            makeClient: w.makeClient as never,
          });
          expect(w.cw.at(c.number)).toEqual(before);
        }
      });
    });

    test("B reads what A said and none of what it did, also from before a step named its agent", async () => {
      const c = await w.conversation();
      await w.remember(c, [
        new HumanMessage({ id: "h1", content: "quanto custa?" }),
        new AIMessage({
          id: "a1",
          content: "Vou consultar.",
          tool_calls: [{ name: "consulta", args: {}, id: "c1" }],
        }),
        new ToolMessage({
          id: "t1",
          tool_call_id: "c1",
          name: "consulta",
          content: "RESULTADO-DE-A",
        }),
        new AIMessage({ id: "a2", content: "Custa cem reais." }),
      ]);
      const asks = async () => {
        await w.write(c, "e o anual?");
        await w.settle();
        return w.asked.at(-1);
      };
      const toA = await asks();
      expect(toA?.who).toBe("A");
      expect(toA?.text).toContain("RESULTADO-DE-A");
      await w.handOver(c, "A", "B");
      const toB = await asks();
      expect(toB?.who).toBe("B");
      expect(toB?.text).toContain("Custa cem reais.");
      expect(toB?.text).not.toContain("RESULTADO-DE-A");
      await w.handOver(c, "B", "A");
      const again = await asks();
      expect(again?.who).toBe("A");
      expect(again?.text).toContain("RESULTADO-DE-A");
    });

    test("an agent that is not the conversation's reads its own notes as its own", async () => {
      const c = await w.conversation();
      const config = (who: Who) =>
        runScopedOn(appDb, w.ctx, (db) =>
          loadAgentConfig(db, {
            tenantId: w.tenantId,
            instanceId: w.instanceId,
            conversationId: c.number,
            agentId: w.agent[who],
            threadId: `t${c.number}`,
          }),
        );
      expect((await config("A"))?.inboxAgentId).toBeNull();
      await w.handOver(c, "A", "B");
      expect((await config("B"))?.inboxAgentId).toBe(w.agent.A);
      for (const other of ["A", "C"] as const)
        expect((await config(other))?.inboxAgentId).toBeNull();
    });

    test("owed with nobody to answer and no pass armed: the job finds out, and the team gets it at once", async () => {
      const { c } = await owedToB();
      await suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id IN (${w.agent.A}, ${w.agent.B})`;
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
    });

    test("owed by an agent that only watches: the team gets it without the ten minutes", async () => {
      const { c } = await owedToB();
      await updateAgent(w.ctx, w.agent.A, { mode: "monitoring" }, appDb);
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
      await w.settle();
      expect(w.cw.at(c.number).status).toBe("open");
      expect(w.cw.notes.filter((n) => n.id === c.number)).toEqual([]);
    });

    test("owed by an agent whose schedule is closed: the team gets it, and is told no hours of it", async () => {
      const { c } = await owedToB();
      const hours = await suDb.businessHours.create({
        data: {
          tenantId: w.tenantId,
          name: "Nunca agora",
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
      await suDb.agent.update({
        where: { id: w.agent.A },
        data: { businessHoursId: hours.id },
      });
      try {
        await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("open");
        expect(w.answers(c.number)).toEqual([]);
      } finally {
        await suDb.agent.update({
          where: { id: w.agent.A },
          data: { businessHoursId: null },
        });
        await suDb.businessHours.delete({ where: { id: hours.id } });
      }
    });

    test("a turn of B from before it stopped owes nothing any more: A does", async () => {
      const { c, m1 } = await owedToB();
      const { handoverId } = await w.row(c.id);
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
      const owes = (who: Who, last = handoverId) =>
        runScopedOn(appDb, w.ctx, (db) =>
          owedAmong(db, {
            conversationDbId: c.id,
            last,
            as: { agentId: w.agent[who], handoverId: last },
            messageIds: [m1],
          }),
        );
      expect([...(await owes("A"))]).toEqual([m1]);
      expect([...(await owes("B"))]).toEqual([]);
      // Nor one that took its turn under another handover.
      expect([...(await owes("A", (handoverId as bigint) + 1n))]).toEqual([]);
    });
  });

  describe("with the event lost, or with nobody to hand it to", () => {
    test("the state written by itself ends it", async () => {
      const open = async () => {
        const c = await w.conversation(botOf("B"));
        await w.handOver(c, "A", "B");
        return c;
      };
      const moved = await open();
      await suDb.$executeRaw`UPDATE conversations SET inbox_id = ${w.inbox.Y} WHERE id = ${moved.id}`;
      w.cw.move(moved.number, { inboxId: 411 });
      await w.write(moved, "oi");
      await w.settle();
      expect(w.answers(moved.number)).toEqual(["C"]);
      for (const [status, holder] of [
        ["resolved", botOf("B")],
        ["open", PERSON],
      ] as const) {
        const c = await open();
        await suDb.$executeRaw`
          UPDATE conversations SET status = ${status}, assignee_type = ${holder.type}, assignee_id = ${holder.id}
           WHERE id = ${c.id}`;
        await w.move(c, { status: "pending", holder: NOBODY });
        await w.write(c, "oi");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["A"]);
      }
      const inbox = await open();
      await suDb.$executeRaw`UPDATE inboxes SET agent_id = ${w.agent.C} WHERE id = ${w.inbox.X}`;
      w.cw.attached.set(410, BOT.C);
      await w.write(inbox, "oi");
      await w.settle();
      expect(w.answers(inbox.number)).toEqual(["C"]);
    });

    test("the inbox, the conversation and the account can still be deleted", async () => {
      for (const sql of [
        `DELETE FROM conversations WHERE tenant_id = ${w.tenantId}`,
        `DELETE FROM inboxes WHERE tenant_id = ${w.tenantId}`,
        `DELETE FROM agents WHERE tenant_id = ${w.tenantId}`,
        `DELETE FROM chatwoot_instances WHERE tenant_id = ${w.tenantId}`,
        `DELETE FROM tenants WHERE id = ${w.tenantId}`,
      ]) {
        await w.reset();
        await owedToB();
        await expect(
          suDb.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(sql);
            throw new Error("deleted");
          }),
        ).rejects.toThrow("deleted");
      }
    });

    test("an agent that cannot answer is refused, and A goes on", async () => {
      await suDb.agent.update({
        where: { id: w.agent.C },
        data: { mode: "monitoring" },
      });
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: { enabled: false },
      });
      const c = await w.conversation();
      expect(await w.handOver(c, "A", "B")).toEqual({
        ok: false,
        reason: "cannot-answer",
      });
      expect(await w.handOver(c, "A", "C")).toEqual({
        ok: false,
        reason: "cannot-answer",
      });
      expect(await w.handOver(c, "A", "A")).toEqual({
        ok: false,
        reason: "same-agent",
      });
      expect(await w.handOver(c, "B", "C")).toEqual({
        ok: false,
        reason: "not-the-responder",
      });
      await w.write(c, "oi");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
      const taken = await w.conversation(PERSON, { status: "open" });
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: { enabled: true },
      });
      expect(await w.handOver(taken, "A", "B")).toEqual({
        ok: false,
        reason: "not-held-by-us",
      });
    });

    test("a conversation of another account with the same number says nothing of this one", async () => {
      const other = await seedChatwootInstance(suDb, {
        tenantId: w.tenantId,
        accountId: 990_001,
      });
      try {
        const c = await w.conversation();
        const twin = await suDb.conversation.create({
          data: {
            tenantId: w.tenantId,
            chatwootInstanceId: other.id,
            chatwootConversationId: c.number,
            threadId: `twin-${c.number}`,
            status: "pending",
          },
        });
        const last = await suDb.conversationHandover.create({
          data: {
            tenantId: w.tenantId,
            conversationId: twin.id,
            fromAgentId: w.agent.A,
            toAgentId: w.agent.C,
          },
        });
        await suDb.conversation.update({
          where: { id: twin.id },
          data: { handoverId: last.id },
        });
        await w.handOver(c, "A", "B");
        const { agentId } = await runScopedOn(appDb, w.ctx, (db) =>
          responderOf(db, {
            conversation: { tenantId: w.tenantId, conversationId: c.number },
            stored: w.inbox.X,
          }),
        );
        expect(agentId).toBe(w.agent.B);
      } finally {
        await suDb.chatwootInstance.delete({ where: { id: other.id } });
      }
    });

    test("whoever asks outside the webhook gets B too", async () => {
      const c = await w.conversation(botOf("A"));
      await w.handOver(c, "A", "B");
      const name = async () => [
        (await listConversations(w.ctx, {}, appDb)).items.find(
          (r) => r.id === String(c.id),
        )?.agentName,
        (await getConversationDetail(w.ctx, c.id, appDb))?.agentName,
      ];
      expect(await name()).toEqual(["Agente B", "Agente B"]);
      w.say(c.number, {
        content: "sem resposta",
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      await reengageConversation(w.ctx, c.id, w.deps(), appDb);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      await w.handOver(c, "B", "A");
      expect(await name()).toEqual(["Agente A", "Agente A"]);
    });
  });

  describe("each agent keeps its own settings", () => {
    test("the schedule: the message waits for B's, whose notice goes out, and B answers it", async () => {
      const open = await closed("B");
      try {
        const c = await w.conversation();
        await w.handOver(c, "A", "B");
        await w.write(c, "oi");
        expect(
          w.sent.filter((s) => s.conv === c.number).map((s) => s.content),
        ).toEqual(["fechado B"]);
        expect(w.answers(c.number)).toEqual(["B"]);
        await open();
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B", "B"]);
      } finally {
        await open().catch(() => {});
      }
    });

    test("the schedule: owed to B while B's is closed, the team gets it, whatever B had claimed", async () => {
      for (const claimed of [false, true]) {
        const { c, m1 } = await owedToB();
        const open = await closed("B");
        try {
          if (claimed)
            await suDb.handoverMessage.updateMany({
              where: { conversationId: c.id, messageId: m1 },
              data: {
                state: "CLAIMED",
                claimedAt: new Date(Date.now() - 3 * 60_000),
                claimedBy: crypto.randomUUID(),
                claimedReply: crypto.randomUUID(),
                claimedAfterMessageId: m1,
              },
            });
          await w.settle();
          expect(w.cw.at(c.number).status).toBe("open");
          expect(w.sent.filter((s) => s.conv === c.number)).toEqual([]);
        } finally {
          await open();
        }
      }
    });

    for (const who of ["A", "B"] as const)
      test(`the mode: owed to ${who}, in test and never activated here, the team gets it`, async () => {
        const { c } = await owedToB();
        await suDb.agent.update({
          where: { id: w.agent[who] },
          data: { mode: "test" },
        });
        // By itself, so no pass over the inbox is armed and the job finds out.
        if (who === "A")
          await suDb.$executeRaw`UPDATE agents SET enabled = false WHERE id = ${w.agent.B}`;
        await w.settle();
        expect(w.cw.at(c.number).status).toBe("open");
        expect(w.answers(c.number)).toEqual([]);
      });

    test("the schedule and the mode are B's as they are when it answers, not at the handover", async () => {
      const open = await closed("B");
      try {
        const { c } = await owedToB();
        await open();
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      } finally {
        await open().catch(() => {});
      }
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: { mode: "test" },
      });
      const { c } = await owedToB();
      await suDb.conversation.update({
        where: { id: c.id },
        data: { testActivatedAt: new Date() },
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    for (const why of ["its schedule closed", "in test, never activated here"])
      for (const when of ["before B's job runs", "while B's model runs"])
        test(`moved ${when} to the inbox of an agent with ${why}: the team gets it`, async () => {
          const { c } = await owedToB();
          const open = why === "its schedule closed" ? await closed("C") : null;
          if (open === null)
            await suDb.agent.update({
              where: { id: w.agent.C },
              data: { mode: "test" },
            });
          try {
            if (when === "before B's job runs") await w.move(c, { inbox: "Y" });
            else
              w.duringModel(async (who) => {
                if (who !== "B") return;
                w.duringModel(null);
                await w.move(c, { inbox: "Y" });
              });
            await w.settle();
            expect(w.answers(c.number)).toEqual([]);
            expect(w.cw.at(c.number).status).toBe("open");
          } finally {
            await open?.();
          }
        });

    test("the mode: activated in the other half of a channel redirect, B answers what is owed", async () => {
      const { c } = await owedToB();
      const [here, there] = await Promise.all(
        [w.inbox.X, w.inbox.Y].map((id) =>
          suDb.inbox.findUniqueOrThrow({ where: { id } }),
        ),
      );
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: {
          mode: "test",
          settings: {
            channelRedirect: {
              enabled: true,
              entryInboxId: there?.chatwootInboxId,
              widgetInboxId: here?.chatwootInboxId,
            },
          },
        },
      });
      const { id: contactId } = await suDb.contact.create({
        data: {
          tenantId: w.tenantId,
          chatwootInstanceId: w.instanceId,
          chatwootContactId: 7_700_001,
        },
      });
      const other = await w.conversation(undefined, { inbox: "Y" });
      await suDb.conversation.update({
        where: { id: other.id },
        data: { contactId, testActivatedAt: new Date() },
      });
      await suDb.conversation.update({
        where: { id: c.id },
        data: { contactId },
      });
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

    test("a process that runs no debounce worker leaves the message to the job that has the owed one", async () => {
      await debounce("B", false);
      const { c } = await owedToB();
      const saved = config.debounceWorker.enabled;
      config.debounceWorker.enabled = false;
      try {
        await w.write(c, "E aceita boleto?");
        expect(w.answers(c.number)).toEqual([]);
      } finally {
        config.debounceWorker.enabled = saved;
      }
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.asked.at(-1)?.text).toContain("plano anual");
      expect(w.asked.at(-1)?.text).toContain("boleto");
    });

    test("a process that runs no debounce worker, and a file still arriving: the flush has it too", async () => {
      await debounce("B", false);
      const { c } = await owedToB();
      const saved = config.debounceWorker.enabled;
      config.debounceWorker.enabled = false;
      const armOf = (conversationId: number, threadId: string) =>
        resolveArmConfig({
          tenantId: w.tenantId,
          instanceId: w.instanceId,
          conversationId,
          chatwootInboxId: INBOX.X,
          threadId,
          mediaArriving: true,
          base: appDb,
        });
      try {
        expect(await armOf(c.number, "t")).toMatchObject({
          enabled: true,
          lateMedia: true,
        });
        await debounce("A", false);
        const never = await w.conversation();
        expect(await armOf(never.number, "t")).toBeNull();
      } finally {
        config.debounceWorker.enabled = saved;
      }
    });

    test("the schedule: A's being closed holds nothing of B", async () => {
      const open = await closed("A");
      try {
        const c = await w.conversation();
        await w.handOver(c, "A", "B");
        await w.write(c, "oi");
        await w.settle();
        expect(
          w.sent.filter((s) => s.conv === c.number).map((s) => s.content),
        ).toEqual(["resposta de B"]);
      } finally {
        await open();
      }
    });

    // A conversation A answered some minutes ago, with a follow-up of one minute due.
    const followUpDue = async (step: { resolve?: boolean } = {}) => {
      for (const who of ["A", "B"] as const)
        await suDb.agent.update({
          where: { id: w.agent[who] },
          data: {
            settings: {
              followUp: {
                enabled: true,
                steps: [
                  {
                    delayValue: 1,
                    delayUnit: "minutes",
                    instructions: `RETOMADA-${who}`,
                    ...step,
                  },
                ],
              },
            },
            followUpArmedAt: new Date(0),
          },
        });
      const c = await w.conversation();
      const { threadId } = await suDb.conversation.update({
        where: { id: c.id },
        data: {
          lastEventAt: new Date(Date.now() - 5 * 60_000),
          lastInboundAt: new Date(Date.now() - 5 * 60_000),
          lastInboundMessageId: 50,
          lastRepliedMessageId: 51,
          lastRepliedAt: new Date(Date.now() - 4 * 60_000),
          lastHandledMessageId: 50,
        },
        select: { threadId: true },
      });
      const { id } = await suDb.schedulerJob.create({
        data: {
          tenantId: w.tenantId,
          kind: "FOLLOWUP",
          dedupeKey: `followup:${threadId}`,
          runAt: new Date(),
          payload: { threadId, stepIndex: 0 },
        },
      });
      return { c, jobId: id };
    };

    test("the follow-up: one armed before is B's by the time it is due", async () => {
      const { c, jobId } = await followUpDue();
      await w.handOver(c, "A", "B");
      expect(
        (await suDb.schedulerJob.findUniqueOrThrow({ where: { id: jobId } }))
          .status,
      ).toBe("PENDING");
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.asked.at(-1)?.text).toContain("RETOMADA-B");
      expect(JSON.stringify(w.asked)).not.toContain("RETOMADA-A");
    });

    // By the turn itself, or by somebody else while it runs.
    const HANDS_OVER = [
      ["A's hands the conversation over", (run: () => unknown) => run()],
      ["handed over from outside A's", AsyncLocalStorage.snapshot()],
    ] as const;

    for (const [name, from] of HANDS_OVER)
      test(`the follow-up: ${name}, which asks for a person in its silence: B has it, not the team`, async () => {
        const { c } = await followUpDue();
        let called = false;
        w.says((who) => {
          if (who !== "A") return null;
          if (called) return new AIMessage("");
          called = true;
          return new AIMessage({
            content: "",
            tool_calls: [
              { name: "skip_reply", args: { reason: "needs_human" }, id: "s" },
            ],
          });
        });
        w.duringModel(async (who) => {
          if (who !== "A") return;
          w.duringModel(null);
          expect(await from(() => w.handOver(c, "A", "B"))).toMatchObject({
            ok: true,
          });
        });
        await w.settle1();
        expect(called).toBe(true);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect((await w.row(c.id)).handover?.endedAt).toBeNull();
      });

    for (const [name, from] of HANDS_OVER)
      test(`the follow-up: ${name}, which asks to close it: B has it`, async () => {
        const { c } = await followUpDue();
        let step = 0;
        w.says((who) =>
          who !== "A"
            ? null
            : step++ === 0
              ? new AIMessage({
                  content: "",
                  tool_calls: [
                    { name: "resolve_conversation", args: {}, id: "r" },
                  ],
                })
              : new AIMessage(""),
        );
        w.duringModel(async (who) => {
          if (who !== "A") return;
          w.duringModel(null);
          expect(await from(() => w.handOver(c, "A", "B"))).toMatchObject({
            ok: true,
          });
        });
        await w.settle1();
        expect(step).toBeGreaterThan(1);
        expect(w.cw.at(c.number).status).toBe("pending");
        expect((await w.row(c.id)).handover?.endedAt).toBeNull();
      });

    test("A's turn transfers it to a person after it was handed over from outside: the team has it, and nobody answers over it", async () => {
      const outside = AsyncLocalStorage.snapshot();
      const c = await w.conversation();
      const id = await w.write(c, "Qual o preço?");
      let called = false;
      w.says((who) => {
        if (who !== "A") return null;
        if (called) return new AIMessage("");
        called = true;
        return new AIMessage({
          content: "",
          tool_calls: [
            { name: "handoff_to_human", args: { reason: "pediu" }, id: "h" },
          ],
        });
      });
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        expect(
          await outside(() => w.handOver(c, "A", "B", [id])),
        ).toMatchObject({ ok: true, owed: [id] });
      });
      await w.settle1();
      expect(w.cw.at(c.number).status).toBe("open");
      await w.move(c, { status: "open" });
      await w.settle();
      expect(w.answers(c.number)).toEqual([]);
      expect(w.cw.at(c.number).status).toBe("open");
      const row = await w.row(c.id);
      expect(row.handover?.endedAt).not.toBeNull();
      expect(row.handoverMessages.map((m) => m.state)).toEqual(["SETTLED"]);
    });

    // The channel refuses the last message of the conversation, and Chatwoot tells these bots.
    const refuse = async (
      c: { number: number },
      code: string,
      routes: Who[],
    ) => {
      const last = w.page(c.number).at(-1);
      if (!last) throw new Error("nothing was sent");
      last.content_attributes = {
        ...last.content_attributes,
        external_error: `${code}: refused`,
      };
      await w.deliver(c, { message: last.id }, routes);
    };

    for (const handed of [true, false])
      test(`the follow-up: the channel refused ${handed ? "B's answer to the message it was left" : "A's answer, with nothing handed over"}: the team gets the conversation`, async () => {
        const { c, jobId } = await followUpDue();
        const m1 = w.say(c.number, {
          content: "Qual o preço?",
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
        const who = handed ? "B" : "A";
        if (handed) {
          await w.handOver(c, "A", "B", [m1]);
          await suDb.schedulerJob.update({
            where: { id: jobId },
            data: { runAt: new Date(Date.now() + 3_600_000) },
          });
          await w.settle1();
        } else {
          w.say(c.number, {
            content: "resposta de A",
            message_type: 1,
            sender: { id: BOT.A, type: "agent_bot" },
            content_attributes: {
              fazer_ai_send_id: replySendId(newReplyKey(crypto.randomUUID())),
            },
          });
        }
        expect(w.page(c.number).at(-1)?.sender?.id).toBe(BOT[who]);
        await refuse(c, "131026", ["A"]);
        const past = new Date(Date.now() - 5 * 60_000);
        for (const m of w.page(c.number))
          m.created_at = Math.floor(past.getTime() / 1000);
        await suDb.conversation.update({
          where: { id: c.id },
          data: {
            lastEventAt: past,
            lastInboundAt: past,
            lastInboundMessageId: m1,
            lastRepliedMessageId: m1,
            lastRepliedAt: past,
            lastHandledMessageId: m1,
          },
        });
        await suDb.schedulerJob.update({
          where: { id: jobId },
          data: { runAt: new Date() },
        });
        await w.settle1();
        expect(w.cw.at(c.number).status).toBe("open");
      });

    for (const holder of ["nobody", "B"] as const)
      test(`the channel refuses B's answer, held by ${holder}: it goes out again, once`, async () => {
        const { c } = await owedToB();
        await w.settle();
        if (holder === "B") await w.move(c, { holder: botOf("B") });
        expect(w.answers(c.number)).toEqual(["B"]);
        await refuse(c, "131000", holder === "B" ? ["A", "B"] : ["A"]);
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B", "B"]);
        const refusals = await flowLogRows(suDb, {
          where: { conversationId: c.id, stage: "channel_error" },
          orderBy: { id: "asc" },
        });
        expect(refusals).toHaveLength(1);
        expect(w.cw.at(c.number).status).toBe("pending");
      });

    test("the channel refuses a message of B in a conversation never handed over: A's route leaves it", async () => {
      const c = await w.conversation();
      w.say(c.number, {
        content: "de B",
        message_type: 1,
        sender: { id: BOT.B, type: "agent_bot" },
        content_attributes: { fazer_ai_send_id: "engine:1" },
      });
      await refuse(c, "131000", ["A"]);
      expect(
        await suDb.schedulerJob.count({
          where: { tenantId: w.tenantId, kind: "MEDIA_TEXT_FALLBACK" },
        }),
      ).toBe(0);
    });

    test("the follow-up: A's last step closes the conversation, and it hands it over instead", async () => {
      const { c } = await followUpDue({ resolve: true });
      w.duringModel(async (who) => {
        if (who !== "A") return;
        w.duringModel(null);
        expect(await w.handOver(c, "A", "B")).toMatchObject({ ok: true });
      });
      await w.settle1();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      expect((await w.row(c.id)).handover?.endedAt).toBeNull();
    });

    test("the follow-up: B's last step closes the conversation, and it gives it back instead", async () => {
      const { c } = await followUpDue({ resolve: true });
      await w.handOver(c, "A", "B");
      w.duringModel(async (who) => {
        if (who !== "B") return;
        w.duringModel(null);
        expect(await w.handOver(c, "B", "A")).toMatchObject({ ok: true });
      });
      await w.settle1();
      expect(w.answers(c.number)).toEqual(["B"]);
      expect(w.cw.at(c.number).status).toBe("pending");
      expect((await w.row(c.id)).handover?.endReason).toBe("RETURNED");
    });

    test("the mode: a command works while B, in test, has the conversation, and is text to A", async () => {
      await suDb.agent.update({
        where: { id: w.agent.B },
        data: { mode: "test" },
      });
      try {
        const c = await w.conversation();
        await suDb.conversation.update({
          where: { id: c.id },
          data: { testActivatedAt: new Date() },
        });
        await w.handOver(c, "A", "B");
        await w.write(c, "oi");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        const before = w.asked.length;
        await w.write(c, "/reset");
        await w.settle();
        expect(w.asked.length).toBe(before);
        // The reset ended the handover, and to A in production it is a message like any other.
        await w.write(c, "/reset");
        await w.settle();
        expect(w.asked.at(-1)?.who).toBe("A");
      } finally {
        await suDb.agent.update({
          where: { id: w.agent.B },
          data: { mode: "production" },
        });
      }
    });
  });

  describe("stopping an agent", () => {
    const states = async () => {
      const out = new Map<number, string>();
      for (const r of await suDb.conversation.findMany({
        where: { tenantId: w.tenantId },
      }))
        out.set(r.chatwootConversationId, `${r.status}/${r.assigneeId}`);
      return out;
    };

    for (const stop of ["off", "deleted"])
      test(`B ${stop}: what it was handed in A's inbox goes to A`, async () => {
        const mine = [];
        for (const holder of [botOf("B"), botOf("A"), NOBODY]) {
          const c = await w.conversation(holder);
          await w.handOver(c, "A", "B");
          mine.push(c);
        }
        const others = [
          await w.conversation(botOf("A")),
          await w.conversation(PERSON),
          await w.conversation({ type: "AgentBot", id: FOREIGN_BOT }),
        ];
        const before = await states();
        expect(await previewAgentStop(w.ctx, w.agent.B, appDb)).toMatchObject({
          count: 3,
          goesTo: "agent",
        });
        if (stop === "off")
          await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
        else await deleteAgent(w.ctx, w.agent.B, appDb);
        await w.settle();
        const after = await states();
        for (const c of others)
          expect(after.get(c.number)).toBe(before.get(c.number) as string);
        for (const c of mine) {
          await w.write(c, "oi");
          await w.settle();
          expect(w.answers(c.number)).toEqual(["A"]);
          expect(w.cw.at(c.number).status).toBe("pending");
        }
      });

    test("A off: the ones B is answering stay, and go to the team with B", async () => {
      const { c: owed } = await owedToB(botOf("B"));
      const free = await w.conversation();
      await w.handOver(free, "A", "B");
      const hers = [await w.conversation(botOf("A")), await w.conversation()];
      expect(await previewAgentStop(w.ctx, w.agent.A, appDb)).toMatchObject({
        count: 2,
        goesTo: "team",
      });
      w.cw.writes.length = 0;
      await updateAgent(w.ctx, w.agent.A, { enabled: false }, appDb);
      await w.settle();
      expect(w.cw.writes.map((x) => x.id).toSorted()).toEqual(
        hers.map((c) => c.number),
      );
      expect(w.answers(owed.number)).toEqual(["B"]);
      for (const c of [owed, free]) {
        w.sent.length = 0;
        await w.write(c, "oi");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
        expect(w.cw.at(c.number).status).toBe("pending");
      }
      expect(await previewAgentStop(w.ctx, w.agent.B, appDb)).toMatchObject({
        count: 2,
        goesTo: "team",
      });
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
      await w.settle();
      for (const c of [owed, free])
        expect(w.cw.at(c.number).status).toBe("open");
    });

    test("A about to be deleted: the console counts the ones B has too, and only then", async () => {
      const own = await w.conversation(botOf("A"));
      const theirs = await w.conversation();
      await w.handOver(theirs, "A", "B");
      const count = async (deleting: boolean) =>
        (await previewAgentStop(w.ctx, w.agent.A, appDb, { deleting })).count;
      expect(await count(false)).toBe(1);
      expect(await count(true)).toBe(2);
      await deleteAgent(w.ctx, w.agent.A, appDb);
      await w.settle();
      for (const c of [own, theirs])
        expect(w.cw.at(c.number).status).toBe("open");
    });

    test("B about to stop with A only watching: the console counts the ones left waiting, as the pass does", async () => {
      const answered = await w.conversation(botOf("A"));
      await w.handOver(answered, "A", "B");
      await w.write(answered, "oi");
      await w.settle();
      expect(w.answers(answered.number)).toEqual(["B"]);
      await suDb.conversation.update({
        where: { id: answered.id },
        data: { assigneeType: "AgentBot", assigneeId: BOT.A },
      });
      w.cw.move(answered.number, {
        assigneeType: "AgentBot",
        assigneeId: BOT.A,
      });
      const { c: owed } = await owedToB(botOf("A"));
      await suDb.$executeRaw`UPDATE agents SET mode = 'monitoring' WHERE id = ${w.agent.A}`;
      expect(await previewAgentStop(w.ctx, w.agent.B, appDb)).toMatchObject({
        count: 1,
        goesTo: "team",
      });
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
      await w.settle();
      expect(w.cw.at(owed.number).status).toBe("open");
      expect(w.cw.at(answered.number).status).toBe("pending");
    });

    test("B about to stop with A outside its schedule: the ones B owes are counted for the team, as the pass does", async () => {
      const { c: owed } = await owedToB(botOf("B"));
      const free = await w.conversation(botOf("B"));
      await w.handOver(free, "A", "B");
      const open = await closed("A");
      try {
        expect(await previewAgentStop(w.ctx, w.agent.B, appDb)).toMatchObject({
          count: 1,
          goesTo: "team",
          toAgent: 1,
        });
        await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
        await w.settle();
        expect(w.cw.at(owed.number).status).toBe("open");
        expect(w.cw.at(free.number).status).toBe("pending");
      } finally {
        await open();
      }
    });

    // The mirror says `open` before Chatwoot is asked, and goes back when it refuses.
    describe("opened here, and not in Chatwoot yet", () => {
      const claimed = async () => {
        const { c, m1 } = await owedToB();
        const row = await suDb.conversation.findUniqueOrThrow({
          where: { id: c.id },
        });
        expect(
          await claimOpenForHumanQueue({
            tenantId: w.tenantId,
            instanceId: w.instanceId,
            conversationId: c.number,
            seen: {
              statusAt: row.chatwootStatusAt,
              ownershipChangedAt: row.chatwootOwnershipChangedAt,
              assigneeType: row.assigneeType,
              assigneeId: row.assigneeId,
              consoleWriteAtMessageId: row.consoleWriteAtMessageId,
            },
            base: appDb,
          }),
        ).not.toBeNull();
        const after = await w.row(c.id);
        expect(after.handover?.endedAt).toBeNull();
        expect(after.handoverMessages.map((m) => m.state)).toEqual(["OWED"]);
        return { c, m1 };
      };
      const over = async (id: bigint) => {
        const row = await w.row(id);
        expect(row.handover?.endReason).toBe("TAKEN_BY_PERSON");
        expect(row.handoverMessages.map((m) => m.state)).toEqual(["SETTLED"]);
      };

      test("Chatwoot refuses: B has the conversation, and answers", async () => {
        const { c } = await claimed();
        await suDb.conversation.update({
          where: { id: c.id },
          data: { status: "pending", statusClaimUntil: new Date(0) },
        });
        await w.settle();
        expect(w.answers(c.number)).toEqual(["B"]);
      });

      test("Chatwoot gives the change its version: it is the team's", async () => {
        const { c } = await claimed();
        await suDb.conversation.update({
          where: { id: c.id },
          data: { statusClaimStampedAt: Date.now() / 1000 },
        });
        await over(c.id);
      });

      test("Chatwoot's own event says so: it is the team's", async () => {
        const { c } = await claimed();
        await w.move(c, { status: "open" });
        await over(c.id);
      });

      test("opened by somebody after a claim that ran out: it is the team's", async () => {
        const { c } = await claimed();
        await suDb.conversation.update({
          where: { id: c.id },
          data: { status: "pending" },
        });
        await w.move(c, { status: "open" });
        await over(c.id);
      });
    });

    test("the inbox goes to C: so do the ones with B", async () => {
      const { c: owed } = await owedToB(botOf("A"));
      const free = await w.conversation(botOf("B"));
      await w.handOver(free, "A", "B");
      const hers = await w.conversation(botOf("A"));
      const theirs = await w.conversation(PERSON, { status: "open" });
      expect(
        await previewInboxChange(w.ctx, w.inbox.X, w.agent.C, appDb),
      ).toMatchObject({ count: 3, goesTo: "agent" });
      await bindInbox(
        w.ctx,
        w.inbox.X,
        w.agent.C,
        { makeClient: w.makeClient as never },
        appDb,
      );
      await w.settle();
      expect(w.answers(owed.number)).toEqual(["C"]);
      w.sent.length = 0;
      for (const c of [owed, free, hers]) {
        await w.write(c, "oi");
        await w.settle();
        expect(w.answers(c.number)).toEqual(["C"]);
      }
      expect(w.cw.at(theirs.number)).toMatchObject({
        status: "open",
        assigneeId: 5,
      });
    });

    // Unlike A switched off, which leaves the conversation with B: an inbox with no agent has nobody to
    // take it back later.
    for (const holder of [botOf("B"), botOf("A"), NOBODY])
      for (const owes of [true, false])
        test(`A deleted, held by ${holder.id ?? "nobody"}, ${owes ? "B owing an answer" : "nothing owed"}: the team gets the conversation`, async () => {
          const { c } = owes
            ? await owedToB(holder)
            : { c: await w.conversation(holder) };
          if (!owes) await w.handOver(c, "A", "B");
          await deleteAgent(w.ctx, w.agent.A, appDb);
          await w.settle();
          expect(w.cw.at(c.number).status).toBe("open");
          expect(w.answers(c.number)).toEqual([]);
          const row = await w.row(c.id);
          expect(row.handover?.endedAt).not.toBeNull();
          expect(row.handoverMessages.map((m) => m.state)).toEqual(
            owes ? ["SETTLED"] : [],
          );
          await w.write(c, "alguém?");
          await w.settle();
          expect(w.answers(c.number)).toEqual([]);
        });
  });

  describe("a message Chatwoot never delivered", () => {
    const lost = async (holder = NOBODY) => {
      const c = await w.conversation(holder);
      const id = w.say(c.number, {
        content: "oi, perdido",
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      const m = w.cw.messages.get(c.number)?.[0] as { created_at: number };
      m.created_at = Math.floor(Date.now() / 1000) - 15 * 60;
      return { c, id };
    };
    const recover = async () => {
      await w.reconcile();
      await w.settle();
    };
    const setA = (data: object) =>
      suDb.agent.update({ where: { id: w.agent.A }, data });

    for (const holder of [botOf("B"), botOf("A"), NOBODY])
      for (const [name, a] of [
        ["in production", {}],
        ["watching", { mode: "monitoring" }],
        ["off", { enabled: false }],
      ] as const)
        test(`handed to B, A ${name}, held by ${holder.id ?? "nobody"}`, async () => {
          const { c } = await lost(holder);
          await w.handOver(c, "A", "B");
          await setA(a);
          await recover();
          expect(w.answers(c.number)).toEqual(["B"]);
          await recover();
          expect(w.answers(c.number)).toEqual(["B"]);
        });

    for (const passed of [true, false])
      test(`it reached only the route of B, who holds the conversation, ${passed ? "handed over" : "with no handover"}`, async () => {
        const c = await w.conversation(botOf("B"));
        if (passed) await w.handOver(c, "A", "B");
        const id = await w.write(c, "oi", ["B"]);
        await w.settle();
        expect(w.answers(c.number)).toEqual([]);
        for (const m of w.cw.messages.get(c.number) ?? [])
          if (m.id === id)
            m.created_at = Math.floor(Date.now() / 1000) - 15 * 60;
        for (let pass = 0; pass < 2; pass++) {
          await recover();
          expect(w.answers(c.number)).toEqual([passed ? "B" : "A"]);
        }
      });

    // A message that reached only B's route, sent this long ago.
    const onlyToB = async (minutes: number, passed = false) => {
      const c = await w.conversation(botOf("B"));
      if (passed) await w.handOver(c, "A", "B");
      const id = await w.write(c, "oi", ["B"]);
      await w.settle();
      for (const m of w.cw.messages.get(c.number) ?? [])
        if (m.id === id)
          m.created_at = Math.floor(Date.now() / 1000) - minutes * 60;
      return { c, id };
    };

    for (const passed of [true, false])
      test(`it reached only the route of B, and A's delivery comes after it was recovered, ${passed ? "handed over" : "with no handover"}: one answer`, async () => {
        const { c, id } = await onlyToB(15, passed);
        await recover();
        const once = [passed ? "B" : "A"] as Who[];
        expect(w.answers(c.number)).toEqual(once);
        await w.deliver(c, { message: id }, ["A"]);
        await w.settle();
        await recover();
        expect(w.answers(c.number)).toEqual(once);
      });

    for (const [name, a] of [
      ["off", { enabled: false }],
      ["watching", { mode: "monitoring" }],
      ["in test, not activated", { mode: "test" }],
    ] as const)
      test(`it reached only the route of B, with no handover, and A is ${name}: A does not answer`, async () => {
        await setA(a);
        const { c } = await onlyToB(15);
        await recover();
        await recover();
        expect(w.answers(c.number)).toEqual([]);
        expect(w.asked.map((x) => x.who)).not.toContain("A");
      });

    test("it reached only the route of B, with no handover, and A is out of hours: only its away message", async () => {
      const reopen = await closed("A");
      try {
        const { c } = await onlyToB(15);
        await w.reconcile();
        while (
          await suDb.schedulerJob.count({
            where: {
              tenantId: w.tenantId,
              kind: "DELIVERY_RECOVERY",
              status: "PENDING",
            },
          })
        )
          await w.settle1();
        expect(
          w.sent.filter((s) => s.conv === c.number).map((s) => s.content),
        ).toEqual(["fechado A"]);
        expect(w.asked.map((x) => x.who)).not.toContain("A");
      } finally {
        await reopen();
      }
    });

    // The rows an older version left on other agents' routes are not read back all at once: a pass starts
    // where the last one stopped, and the first of an account goes back six hours.
    for (const [name, minutes, lastPass, read] of [
      ["an hour old, the last pass five minutes ago", 60, 5, false],
      ["since the last pass", 15, 20, true],
      ["seven hours old, on the account's first pass", 7 * 60, null, false],
    ] as const)
      test(`it reached only the route of B, ${name}: ${read ? "it is recovered" : "it stays as it was"}`, async () => {
        const { c } = await onlyToB(minutes);
        await suDb.chatwootInstance.update({
          where: { id: w.instanceId },
          data: {
            reconciledUntil:
              lastPass === null
                ? null
                : new Date(Date.now() - (lastPass + 10) * 60_000),
          },
        });
        await recover();
        expect(w.answers(c.number)).toEqual(read ? ["A"] : []);
        expect(w.cw.at(c.number).status).toBe("pending");
      });

    test("with no handover, or an ended one, it goes by the inbox's agent", async () => {
      const { c } = await lost();
      const ended = await lost();
      await w.handOver(ended.c, "A", "B");
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
      await recover();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(w.answers(ended.c.number)).toEqual(["A"]);
    });

    for (const mode of ["production", "monitoring"])
      for (const when of ["while it lists", "after it ends"])
        test(`handed to B ${when}, A in ${mode}`, async () => {
          await setA({ mode });
          const { c } = await lost();
          let done = false;
          const hand = async () => {
            if (done) return;
            done = true;
            expect(await w.handOver(c, "A", "B")).toMatchObject({ ok: true });
          };
          if (when === "while it lists") w.duringListing(hand);
          await w.reconcile();
          await hand();
          await w.settle();
          expect(w.answers(c.number)).toEqual(["B"]);
        });

    test("a message from before A had the inbox is owed by B, who took the conversation as it was", async () => {
      const { c } = await lost();
      await suDb.inbox.update({
        where: { id: w.inbox.X },
        data: { responderBoundAt: new Date(Date.now() - 60_000) },
      });
      await w.handOver(c, "A", "B");
      await recover();
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    test("a delivery that stopped on the inbox's route, with no role written, is replayed as B's", async () => {
      const c = await w.conversation();
      await w.handOver(c, "A", "B");
      const id = w.say(c.number, {
        content: "oi",
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      const row = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId: w.tenantId,
          chatwootInstanceId: w.instanceId,
          deliveryId: `stranded-${c.number}`,
          event: "message_created",
          status: "DEAD",
          conversationId: c.number,
          inboundMessageId: id,
          routeAgentBotId: BOT.A,
          routeObserved: null,
        },
      });
      await armDeliveryRecovery(w.tenantId, row.id, appDb);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["B"]);
    });

    test("given back while it runs: A answers", async () => {
      const { c } = await lost();
      await w.handOver(c, "A", "B");
      w.duringListing(async () => {
        w.duringListing(null);
        await w.handOver(c, "B", "A");
      });
      await recover();
      expect(w.answers(c.number)).toEqual(["A"]);
    });

    test("each lost message costs no read of its inbox", async () => {
      const cost = async (conversations: number) => {
        for (let i = 0; i < conversations; i++) await lost();
        const before = inboxReads;
        await w.reconcile();
        return inboxReads - before;
      };
      const one = await cost(1);
      expect(await cost(3)).toBe(one);
    });

    test("the inbox goes to C while it is handed over: C answers", async () => {
      const { c } = await lost();
      await w.handOver(c, "A", "B");
      await w.reconcile();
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
  });
});
