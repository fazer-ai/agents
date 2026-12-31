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
import { AIMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { updateAgent } from "@/modules/agents/service";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  BOT,
  botOf,
  handoverWorld,
  NOBODY,
  type Who,
} from "../utils/handover-world";

// A handover that is over, with nothing left owed, changes nothing: the conversation behaves as one never
// handed over. Each case runs on both and compares what the customer got, where the conversation ended,
// and what the team was told.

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

describe.skipIf(!dbUp)("a handover that is over", () => {
  let w: Awaited<ReturnType<typeof handoverWorld>>;
  beforeAll(async () => {
    w = await handoverWorld({
      su: suDb,
      app: appDb,
      slug: `handover-over-${process.pid}`,
    });
  });
  beforeEach(() => w.reset());
  afterAll(async () => {
    await w?.end();
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  type Conv = Awaited<ReturnType<typeof w.conversation>>;
  const ENDS: Record<string, (c: Conv) => Promise<unknown>> = {
    "B gave it back": async (c) => {
      expect(await w.handOver(c, "B", "A")).toMatchObject({ ok: true });
    },
    "B was switched off": async () => {
      await updateAgent(w.ctx, w.agent.B, { enabled: false }, appDb);
    },
  };
  const cameAndWent = async (c: Conv, end: string) => {
    expect(await w.handOver(c, "A", "B")).toMatchObject({ ok: true });
    await ENDS[end]?.(c);
    expect((await w.row(c.id)).handover?.endedAt).not.toBeNull();
  };
  const agentA = (data: object) =>
    suDb.agent.update({ where: { id: w.agent.A }, data });
  const settingsOfA = (settings: object) => agentA({ settings });
  const tool = (name: string, args: object, then = "") => {
    let called = false;
    w.says((who) => {
      if (who !== "A") return null;
      if (called) return new AIMessage(then);
      called = true;
      return new AIMessage({
        content: "",
        tool_calls: [{ name, args: args as Record<string, unknown>, id: "t" }],
      });
    });
  };
  // A answered some minutes ago and its follow-up is due.
  const followUpDue = async (c: Conv, step: object = {}) => {
    await settingsOfA({
      followUp: {
        enabled: true,
        steps: [
          {
            delayValue: 1,
            delayUnit: "minutes",
            instructions: "volte",
            ...step,
          },
        ],
      },
    });
    await agentA({ followUpArmedAt: new Date(0) });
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
    await suDb.schedulerJob.create({
      data: {
        tenantId: w.tenantId,
        kind: "FOLLOWUP",
        dedupeKey: `followup:${threadId}`,
        runAt: new Date(),
        payload: { threadId, stepIndex: 0 },
      },
    });
  };
  const asks = async (c: Conv) => {
    await w.write(c, "Qual o preço?");
    await w.settle();
  };

  // What happens after the handover is long over, and where it leaves a conversation never handed over.
  const CASES: Record<
    string,
    { run: (c: Conv) => Promise<unknown>; leaves?: [Who[], string] }
  > = {
    "a new message": { run: asks, leaves: [["A"], "pending"] },
    "a new message, debounce off": {
      run: async (c) => {
        await settingsOfA({ debounce: { enabled: false } });
        await asks(c);
      },
      leaves: [["A"], "pending"],
    },
    "A's settings refused": {
      run: async (c) => {
        await agentA({ modelConfig: { provider: "nobody", model: 7 } });
        await asks(c);
      },
      leaves: [[], "open"],
    },
    // Nobody answers it either way (#2221): only that the two are the same is asserted.
    "A's credential deleted": {
      run: async (c) => {
        await agentA({
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: "vault:1",
          },
        });
        await asks(c);
      },
    },
    "A out of hours": {
      run: async (c) => {
        const { id } = await suDb.businessHours.create({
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
        await agentA({
          businessHoursId: id,
          settings: {
            debounce: { enabled: false },
            availability: {
              enabled: true,
              awayMessage: "fechado",
              outOfHoursAction: "answer_at_opening",
            },
          },
        });
        try {
          await w.write(c, "Qual o preço?");
        } finally {
          await agentA({ businessHoursId: null });
          await suDb.businessHours.delete({ where: { id } });
        }
      },
      leaves: [["A"], "pending"],
    },
    "A in test, not activated": {
      run: async (c) => {
        await agentA({ mode: "test" });
        await asks(c);
      },
      leaves: [[], "open"],
    },
    "A watching": {
      run: async (c) => {
        await agentA({ mode: "monitoring" });
        await asks(c);
      },
      leaves: [[], "pending"],
    },
    "the model fails every time": {
      run: async (c) => {
        w.duringModel(async () => {
          throw new Error("the model is down");
        });
        await asks(c);
      },
      leaves: [[], "open"],
    },
    "A's silence asks for a person": {
      run: async (c) => {
        tool("skip_reply", { reason: "needs_human" });
        await asks(c);
      },
      leaves: [[], "open"],
    },
    "A closes it": {
      run: async (c) => {
        tool("resolve_conversation", {}, "Até logo!");
        await asks(c);
      },
      leaves: [["A"], "resolved"],
    },
    "A transfers it": {
      run: async (c) => {
        tool("handoff_to_human", { reason: "pediu uma pessoa" });
        await asks(c);
      },
      leaves: [[], "open"],
    },
    "A switched off with the customer waiting": {
      run: async (c) => {
        await w.write(c, "Qual o preço?");
        await updateAgent(w.ctx, w.agent.A, { enabled: false }, appDb);
        await w.settle();
      },
      leaves: [[], "open"],
    },
    "the last follow-up closes it": {
      run: async (c) => {
        await followUpDue(c, { resolve: true });
        await w.settle();
      },
      leaves: [["A"], "resolved"],
    },
    "a follow-up whose silence asks for a person": {
      run: async (c) => {
        await followUpDue(c);
        tool("skip_reply", { reason: "needs_human" });
        await w.settle1();
      },
      leaves: [[], "open"],
    },
    "a message Chatwoot never delivered": {
      run: async (c) => {
        w.say(c.number, {
          content: "oi, perdido",
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
        for (const m of w.cw.messages.get(c.number) ?? [])
          m.created_at = Math.floor(Date.now() / 1000) - 15 * 60;
        await w.reconcile();
        await w.settle();
      },
      leaves: [["A"], "pending"],
    },
  };

  const outcome = async (c: Conv) => ({
    answers: w.answers(c.number),
    status: w.cw.at(c.number).status,
    assignee: w.cw.at(c.number).assigneeId,
    asked: w.asked.map((a) => a.who),
    notes: w.cw.notes.filter((n) => n.id === c.number).map((n) => n.content),
  });

  for (const [name, { run, leaves }] of Object.entries(CASES))
    for (const holder of [NOBODY, botOf("A")])
      test(`${name}, held by ${holder.id ?? "nobody"}: as if there had been none`, async () => {
        const never = await w.conversation(holder);
        await run(never);
        const expected = await outcome(never);
        if (leaves) expect([expected.answers, expected.status]).toEqual(leaves);
        for (const end of Object.keys(ENDS)) {
          await w.reset();
          w.says(null);
          w.duringModel(null);
          const c = await w.conversation(holder);
          await cameAndWent(c, end);
          await w.settle();
          await run(c);
          expect({ end, ...(await outcome(c)) }).toEqual({ end, ...expected });
        }
      });

  for (const end of Object.keys(ENDS))
    test(`${end}, and Chatwoot still has B's bot on it: A answers`, async () => {
      const c = await w.conversation(botOf("B"));
      await cameAndWent(c, end);
      await asks(c);
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

  // The turn of A began before it, and it came and went from outside while the model thought.
  for (const [name, call, status] of [
    [
      "its silence asks for a person",
      ["skip_reply", { reason: "needs_human" }, ""],
      "open",
    ],
    [
      "it closes the conversation",
      ["resolve_conversation", {}, "Até logo!"],
      "resolved",
    ],
  ] as const)
    for (const kind of ["the reply", "the follow-up"])
      for (const end of Object.keys(ENDS))
        test(`during ${kind} of A, where ${name}: it does (${end})`, async () => {
          const outside = AsyncLocalStorage.snapshot();
          const c = await w.conversation();
          if (kind === "the follow-up") await followUpDue(c);
          else await w.write(c, "Qual o preço?");
          const [named, args, then] = call;
          tool(named, args, then);
          let went = false;
          w.duringModel(async () => {
            if (went) return;
            went = true;
            await outside(() => cameAndWent(c, end));
          });
          await w.settle1();
          expect(went).toBe(true);
          expect(w.cw.at(c.number).status).toBe(status);
        });

  for (const state of ["OWED", "CLAIMED"] as const)
    test(`during the follow-up of A, with a message left ${state === "OWED" ? "owed" : "whose answer is being sent"}: its silence calls nobody, and A answers it`, async () => {
      const outside = AsyncLocalStorage.snapshot();
      const c = await w.conversation();
      await followUpDue(c);
      tool("skip_reply", { reason: "needs_human" });
      w.duringModel(async () => {
        w.duringModel(null);
        const id = w.say(c.number, {
          content: "Qual o preço?",
          message_type: 0,
          sender: { id: 77, type: "contact" },
        });
        await outside(async () => {
          expect(await w.handOver(c, "A", "B", [id])).toMatchObject({
            ok: true,
            owed: [id],
          });
          await ENDS["B gave it back"]?.(c);
        });
        if (state === "CLAIMED")
          await suDb.handoverMessage.updateMany({
            where: { conversationId: c.id },
            data: {
              state,
              claimedAt: new Date(Date.now() - 3 * 60_000),
              claimedBy: crypto.randomUUID(),
              claimedReply: crypto.randomUUID(),
              claimedAfterMessageId: id,
            },
          });
      });
      await w.settle1();
      expect(w.cw.at(c.number).status).toBe("pending");
      w.says(null);
      await w.settle();
      expect(w.answers(c.number)).toEqual(["A"]);
      expect(w.cw.at(c.number).status).toBe("pending");
    });

  // B had it for a while, and what is refused now was sent by an agent it was never handed to.
  test("the channel refuses a message of C, who never had it: A's route leaves it", async () => {
    const c = await w.conversation();
    await cameAndWent(c, "B gave it back");
    const refused = async (who: Who) => {
      const id = w.say(c.number, {
        content: `de ${who}`,
        message_type: 1,
        sender: { id: BOT[who], type: "agent_bot" },
        content_attributes: {
          fazer_ai_send_id: "engine:1",
          external_error: "131000: refused",
        },
      });
      await w.deliver(c, { message: id }, ["A"]);
      return suDb.schedulerJob.count({
        where: { tenantId: w.tenantId, kind: "MEDIA_TEXT_FALLBACK" },
      });
    };
    expect(await refused("C")).toBe(0);
    expect(await refused("B")).toBe(1);
  });
});
