import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { clearTurnInFlight, markTurnInFlight } from "@/graph/inflight";
import { isNudgeTurn, nudgeMessage } from "@/graph/markers";
import { runAgentNudge } from "@/graph/nudge";
import { type RollbackPlan, undoRefusedTurn } from "@/graph/refused-turn";
import { FOLLOWUP_SKIP_SENTINEL } from "@/graph/silence";
import {
  claimIngestWrite,
  clearTurnOwning,
  markTurnOwning,
  releaseIngestWrite,
} from "@/graph/thread-claim";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// THE EFFECT ON the memory thread after a proactive turn is generated and then refused.
// `tests/graph/refused-turn.test.ts` proves the RULE; this proves the turn actually reaches it,
// through the real `runAgentNudge`, with a real checkpointer. Without the rollback, a job retired
// during generation leaves the thread holding a reply the customer never got:
//
//   OUTCOME: stale   SENT TO CUSTOMER: []
//   channel: [human] An external system event just occurred…   [ai] Oi, ainda precisa de ajuda?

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
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
let instanceId = 0n;
let inboxDbId = 0n;

// The retirement lands DURING generation, which is the only position that produces the defect: a
// `/reset` before the run starts never reaches the invoke, and one after the send is too late to
// suppress anything.
class RetiringModel extends BaseChatModel {
  constructor(
    private readonly retire: () => void,
    private readonly text: string,
  ) {
    super({});
  }
  _llmType() {
    return "retiring";
  }
  async _generate(): Promise<ChatResult> {
    this.retire();
    return {
      generations: [{ text: this.text, message: new AIMessage(this.text) }],
    };
  }
}

// A follow-up that ACTS and then goes quiet — the shape the proactive rollback plan cannot clean,
// because directive and act are one slice there and any tool call keeps the whole thing.
class LabelsThenSkipsModel {
  async invoke(): Promise<AIMessage> {
    return new AIMessage(FOLLOWUP_SKIP_SENTINEL);
  }
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(): Promise<AIMessage> {
        n++;
        if (n === 1) {
          return new AIMessage({
            content: "",
            tool_calls: [
              {
                name: "set_labels",
                args: { scope: "conversation", label: "follow-up" },
                id: "call_label",
              },
            ],
          });
        }
        return self.invoke();
      },
    };
  }
}

// The same shape as RetiringModel, with an ASYNC hook: the case below has to take a claim from
// inside the generation, which is the only stretch where "another replica started while this turn
// was thinking" can be expressed.
class AwaitingModel extends BaseChatModel {
  constructor(
    private readonly before: () => Promise<void>,
    private readonly text: string,
  ) {
    super({});
  }
  _llmType() {
    return "awaiting";
  }
  async _generate(): Promise<ChatResult> {
    await this.before();
    return {
      generations: [{ text: this.text, message: new AIMessage(this.text) }],
    };
  }
}

// The same retirement, on a turn that transferred the conversation first. The tool call is the whole
// point: it happened, to the outside world, and the history is the only record of it.
class RetiringHandoffModel {
  constructor(
    private readonly retire: () => void,
    private readonly reply: string,
  ) {}
  async invoke(): Promise<AIMessage> {
    return new AIMessage(this.reply);
  }
  bindTools(_tools: unknown) {
    const self = this;
    let n = 0;
    return {
      async invoke(): Promise<AIMessage> {
        n++;
        if (n === 1) {
          return new AIMessage({
            content: "",
            tool_calls: [
              {
                name: "handoff_to_human",
                args: { customerMessage: "Já te transfiro." },
                id: "call_handoff",
              },
            ],
          });
        }
        self.retire();
        return new AIMessage(self.reply);
      },
    };
  }
}

function stub() {
  const messages: Array<[number, string]> = [];
  const notes: Array<[number, string]> = [];
  const client = {
    sendMessage: async (c: number, t: string) => {
      messages.push([c, t]);
      return {};
    },
    sendPrivateNote: async (c: number, t: string) => {
      notes.push([c, t]);
      return {};
    },
    getConversationLabels: async () => [],
    setConversationLabels: async () => ({}),
    toggleStatus: async () => ({}),
    getConversation: async () => ({
      id: 1,
      status: "pending",
      meta: { assignee: null },
    }),
  } as unknown as ChatwootClient;
  return { messages, notes, client, makeClient: async () => client };
}

async function seedConv(convId: number, contactInboxId: number) {
  await suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      inboxId: inboxDbId,
      chatwootConversationId: convId,
      contactInboxId,
      status: "pending",
      assigneeType: null,
      threadId: `${tenantId}:${instanceId}:${convId}`,
      lastEventAt: new Date(),
      lastInboundAt: new Date(),
    },
  });
}

// The attendance that was already on the thread before the nudge fired. Every assertion below is
// about what SURVIVES as much as about what goes: a rollback that took the customer's own words with
// it would be a worse defect than the one it fixes.
async function seedHistory(
  checkpointer: MemorySaver,
  graphThreadId: string,
): Promise<void> {
  await buildThreadStateGraph(checkpointer).updateState(
    { configurable: { thread_id: graphThreadId } },
    {
      messages: [
        new HumanMessage({ id: "hist-1", content: "bom dia" }),
        new AIMessage({ id: "hist-2", content: "Bom dia! Como posso ajudar?" }),
      ],
    },
    THREAD_STATE_NODE,
  );
}

async function channel(
  checkpointer: MemorySaver,
  graphThreadId: string,
): Promise<BaseMessage[]> {
  const state = await buildThreadStateGraph(checkpointer).getState({
    configurable: { thread_id: graphThreadId },
  });
  return ((state.values as { messages?: BaseMessage[] } | undefined)
    ?.messages ?? []) as BaseMessage[];
}

const textOf = (m: BaseMessage): string =>
  typeof m.content === "string" ? m.content : JSON.stringify(m.content);

describe.skipIf(!dbUp)(
  "a refused proactive turn leaves no trace in memory",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "RB", slug: `rb-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 9,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const vault = await suDb.vaultEntry.create({
        data: { tenantId, name: "k", secret: encryptJson("sk") },
        select: { id: true },
      });
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          systemPrompt: "Você é prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${vault.id}`,
          },
        },
      });
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: 9,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `rb-route-${process.pid}`,
          name: "Atendente",
        },
      });
      const inbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 7,
          name: "Suporte",
          agentId: agent.id,
          channelType: "Channel::Whatsapp",
          provider: "whatsapp_cloud",
        },
      });
      inboxDbId = inbox.id;
    });

    afterAll(async () => {
      if (tenantId) {
        for (const table of [
          "llm_usage",
          "scheduler_jobs",
          "agent_threads",
          "conversations",
          "inboxes",
          "agents",
          "vault_entries",
          "chatwoot_instances",
        ]) {
          await suDb.$executeRawUnsafe(
            `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
          );
        }
        await suDb.$executeRawUnsafe(
          `DELETE FROM tenants WHERE id = ${tenantId}`,
        );
      }
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    test("a job retired during generation takes its turn back out of the history", async () => {
      const contactInboxId = 7251;
      await seedConv(9251, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      let wanted = true;
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9251`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        stillWanted: async () => wanted,
        base: appDb,
        deps: {
          makeModel: () =>
            new RetiringModel(() => {
              wanted = false;
            }, "Oi, ainda precisa de ajuda?"),
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });

      expect(outcome).toBe("stale");
      expect(s.messages).toEqual([]);
      expect(s.notes).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      // The turn is gone…
      expect(after.some((m) => isNudgeTurn(m))).toBe(false);
      expect(after.map(textOf).join("\n")).not.toContain(
        "ainda precisa de ajuda",
      );
      // …and the attendance it fired on top of is untouched.
      expect(after.map((m) => m.id)).toEqual(["hist-1", "hist-2"]);
    });

    test("a turn that transferred the conversation keeps its history, refused or not", async () => {
      const contactInboxId = 7252;
      await seedConv(9252, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      let wanted = true;
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9252`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        stillWanted: async () => wanted,
        base: appDb,
        deps: {
          makeModel: () =>
            new RetiringHandoffModel(() => {
              wanted = false;
            }, "Vou te transferir para um atendente.") as never,
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });

      expect(outcome).toBe("stale");
      const after = await channel(checkpointer, graphThreadId);
      // The transfer ran inside the graph and this fence never could reverse it, so the record of it
      // stays: erasing the turn would erase the only account of an act that really happened.
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
      expect(
        after.some((m) => ((m as AIMessage).tool_calls?.length ?? 0) > 0),
      ).toBe(true);
    });

    // The hazard `src/graph/inflight.ts` exists for, asked from this side: a reactive turn invoking on
    // this same memory thread is a read-modify-write of the whole channel, so it will save back
    // whatever it loaded. A removal written underneath it is undone the moment it finishes, and the
    // history ends up exactly where it started with a checkpoint claiming otherwise. Standing down is
    // the honest answer, and this pins that it stands down rather than writing that checkpoint.
    test("another invoke holding the thread defers the rollback instead of racing it", async () => {
      const contactInboxId = 7254;
      await seedConv(9254, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      let wanted = true;
      // A reactive turn that started before this nudge and has not finished. Released in the finally,
      // or every later test on this thread would inherit the claim.
      markTurnInFlight(graphThreadId);
      let outcome: string;
      try {
        outcome = await runAgentNudge({
          ifNotOurs: "note",
          tenantId,
          threadId: `${tenantId}:${instanceId}:9254`,
          nudge: { source: "followup", kind: "inactivity", step: 1 },
          stillWanted: async () => wanted,
          base: appDb,
          deps: {
            makeModel: () =>
              new RetiringModel(() => {
                wanted = false;
              }, "Oi, ainda precisa de ajuda?"),
            makeClient: s.makeClient,
            checkpointer,
            // NOTE: DEPOIS DO TETO DA ESPERA. O nudge espera um invoke mais velho sair, então este
            // estado (reivindicar o thread com outro invoke lendo) só existe passado o teto de
            // `TURN_WAIT_MS`, que são cinco minutos. Um teto já vencido põe o teste exatamente lá.
            turnWaitDeadline: () => Date.now(),
            persistUsage: async () => {},
          },
        });
      } finally {
        clearTurnInFlight(graphThreadId);
      }

      expect(outcome).toBe("stale");
      expect(s.messages).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
      expect(after.map(textOf).join("\n")).toContain("ainda precisa de ajuda");
    });

    // NOTE: The test above is the SAME-process half (a Map this process owns). On the topology
    // docs/deploy.md §4 sanctions, the racing invoke runs on another replica with no entry in this
    // Map, and the rollback reaches this line just after releasing its own durable claim. So the
    // rollback takes `claimIngestWrite`, like every write to the channel from outside an invoke; here
    // the row is claimed and the Map entry dropped, which is what "another replica" looks like.
    test("a turn holding the thread on ANOTHER replica defers the rollback too", async () => {
      const contactInboxId = 7256;
      await seedConv(9256, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const produced = [
        nudgeMessage("An external system event just occurred.", 9256),
        new AIMessage({ id: "rb-x1", content: "Oi, ainda precisa de ajuda?" }),
      ];
      await buildThreadStateGraph(checkpointer).updateState(
        { configurable: { thread_id: graphThreadId } },
        { messages: produced },
        THREAD_STATE_NODE,
      );

      const hold = await markTurnOwning(owner, appDb);
      // The other replica's Map is not ours. Dropping only the local entry leaves the ROW claimed,
      // which is the whole state under test — the durable half answering where the Map cannot.
      clearTurnInFlight(graphThreadId);
      let plan: RollbackPlan;
      try {
        plan = await undoRefusedTurn({
          checkpointer,
          graphThreadId,
          produced,
          kind: "proactive",
          owner,
          base: appDb,
        });
      } finally {
        markTurnInFlight(graphThreadId);
        await clearTurnOwning(owner, appDb, hold);
      }
      expect(plan).toEqual({
        action: "keep",
        reason: "another-invoke-is-reading",
      });
      expect(
        (await channel(checkpointer, graphThreadId)).map(textOf).join("\n"),
      ).toContain("ainda precisa de ajuda");
    });

    // Positive control: with nothing holding the row, the same call REMOVES. Without it the
    // assertion above would pass on a rollback that had simply stopped working.
    test("with the thread free on every replica, the same call removes the turn", async () => {
      const contactInboxId = 7257;
      await seedConv(9257, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const produced = [
        nudgeMessage("An external system event just occurred.", 9257),
        new AIMessage({ id: "rb-y1", content: "Oi, ainda precisa de ajuda?" }),
      ];
      await buildThreadStateGraph(checkpointer).updateState(
        { configurable: { thread_id: graphThreadId } },
        { messages: produced },
        THREAD_STATE_NODE,
      );
      const plan = await undoRefusedTurn({
        checkpointer,
        graphThreadId,
        produced,
        kind: "proactive",
        owner,
        base: appDb,
      });
      expect(plan.action).toBe("remove");
      const after = await channel(checkpointer, graphThreadId);
      expect(after.map(textOf).join("\n")).not.toContain(
        "ainda precisa de ajuda",
      );
      // The attendance that was there before is not this turn's to take.
      expect(after.map(textOf)).toContain("bom dia");
      // ...AND THE CLAIM WENT BACK. A write claim left behind defers every append on this thread
      // until its lease runs out — a rollback that succeeds and then strands the thread is worse
      // than one that never ran. Proven by taking it again: refused, this is still held.
      const again = await claimIngestWrite(owner, appDb);
      expect(again.state).not.toBe("busy");
      await releaseIngestWrite(owner, appDb, again);
    });

    // NOTE: The release runs in a `finally` that fires AFTER the removal has already been
    // written, and it stops the lease renewal before it touches the database, so a transient
    // failure there strands the claim either way, and throwing on top of it turns a clean rollback
    // into an error the caller reports. Ingestion catches its own for the same reason; this catches
    // its own too, and owes a line in the log.
    test("a release that fails does not turn a clean rollback into an error", async () => {
      const contactInboxId = 7262;
      await seedConv(9262, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const produced = [
        nudgeMessage("An external system event just occurred.", 9262),
        new AIMessage({ id: "rb-z1", content: "Oi, ainda precisa de ajuda?" }),
      ];
      await buildThreadStateGraph(checkpointer).updateState(
        { configurable: { thread_id: graphThreadId } },
        { messages: produced },
        THREAD_STATE_NODE,
      );
      // The `agent_threads` row has to EXIST first, or the claim falls to its insert path and spends
      // a second transaction — which the proxy below would then fail, testing the claim instead of
      // the release. A turn claim taken and released leaves the row behind with no holders.
      await clearTurnOwning(owner, appDb, await markTurnOwning(owner, appDb));
      // With the row there, the claim spends ONE scoped transaction and the release spends the next. Failing from the second on is therefore
      // "the claim worked, the release did not", and the count is asserted so a change in either
      // one's shape shows up here instead of silently testing nothing.
      let scoped = 0;
      const flaky = new Proxy(appDb, {
        get(target, prop, receiver) {
          if (prop !== "$extends") return Reflect.get(target, prop, receiver);
          return (...args: unknown[]) => {
            const ext = (
              target as unknown as { $extends: (...a: unknown[]) => object }
            ).$extends(...args);
            return new Proxy(ext, {
              get(et, ep, er) {
                if (ep !== "$transaction") return Reflect.get(et, ep, er);
                return async (...targs: unknown[]) => {
                  scoped++;
                  if (scoped > 1) throw new Error("db is down");
                  return (
                    et as unknown as {
                      $transaction: (...a: unknown[]) => Promise<unknown>;
                    }
                  ).$transaction(...targs);
                };
              },
            });
          };
        },
      }) as typeof appDb;

      const plan = await undoRefusedTurn({
        checkpointer,
        graphThreadId,
        produced,
        kind: "proactive",
        owner,
        base: flaky,
      });
      expect(plan.action).toBe("remove");
      expect(scoped).toBeGreaterThanOrEqual(2);
      const after = await channel(checkpointer, graphThreadId);
      expect(after.map(textOf).join("\n")).not.toContain(
        "ainda precisa de ajuda",
      );
      // The stranded claim is real and is the lease's problem, not this call's: released by hand so
      // the next test on this thread is not blocked by it.
      await appDb.$executeRawUnsafe(
        `UPDATE agent_threads SET ingest_write_until = NULL, ingest_write_token = NULL
           WHERE tenant_id = ${tenantId} AND chatwoot_instance_id = ${instanceId}
             AND contact_inbox_id = ${contactInboxId}`,
      );
    });

    // NOTE: THE WIRING: the two tests above call `undoRefusedTurn` directly, so a caller that stopped
    // passing its owner would leave them green. The other replica's turn is taken DURING generation,
    // the only position that produces the case (turn claims are counted, so B joining while A holds
    // is ordinary; B must still be there when A reaches its rollback). Its Map entry is dropped at
    // once: another replica holds none here, and one left would let the Map answer instead of the row.
    test("the nudge hands its owner down, so another replica defers it too", async () => {
      const contactInboxId = 7258;
      await seedConv(9258, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const owner = { tenantId, instanceId, contactInboxId, graphThreadId };
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      let wanted = true;
      let otherReplica: Awaited<ReturnType<typeof markTurnOwning>> | null =
        null;
      let outcome: string;
      try {
        outcome = await runAgentNudge({
          ifNotOurs: "note",
          tenantId,
          threadId: `${tenantId}:${instanceId}:9258`,
          nudge: { source: "followup", kind: "inactivity", step: 1 },
          stillWanted: async () => wanted,
          base: appDb,
          deps: {
            makeModel: () =>
              new AwaitingModel(async () => {
                wanted = false;
                otherReplica = await markTurnOwning(owner, appDb);
                clearTurnInFlight(graphThreadId);
              }, "Oi, ainda precisa de ajuda?"),
            makeClient: s.makeClient,
            checkpointer,
            persistUsage: async () => {},
          },
        });
      } finally {
        if (otherReplica) {
          markTurnInFlight(graphThreadId);
          await clearTurnOwning(owner, appDb, otherReplica);
        }
      }
      expect(outcome).toBe("stale");
      expect(s.messages).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
      expect(after.map(textOf).join("\n")).toContain("ainda precisa de ajuda");
    });

    // NOTE: An agent that can bind no tool is told to say nothing with the token, and a follow-up
    // that does so ends "silent", not refused, so the refusal rollback never sees it. A token left in
    // the shared contact-inbox thread would read as something the customer was told, and repeating it
    // would cost that customer their answer (the reactive rule reads a reply of only the token as
    // silence).
    test("a silent follow-up leaves its own token out of the thread", async () => {
      const contactInboxId = 7259;
      await seedConv(9259, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9259`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        base: appDb,
        deps: {
          makeModel: () => new RetiringModel(() => {}, FOLLOWUP_SKIP_SENTINEL),
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });
      expect(outcome).toBe("silent");
      expect(s.messages).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      // NOTE: Positive control: a probe that found nothing proves nothing. The attendance that was
      // already there is not this turn's to take.
      expect(after.map(textOf)).toContain("bom dia");
      expect(
        after.filter((m) => textOf(m).includes(FOLLOWUP_SKIP_SENTINEL)),
      ).toEqual([]);
      // NOTE: The DIRECTIVE stays: silence and refusal want different plans. The proactive plan
      // takes directive and answer together, so it keeps everything once a tool ran (right for a
      // refusal, but it would leave the token on a follow-up that labelled before going quiet). The
      // reactive plan names the trailing assistant run, so the act and directive stay and only the
      // unread sentence comes out. An event the agent chose not to answer is what actually happened.
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
    });

    // NOTE: The case that needs the reactive plan: a follow-up that DID something and then went
    // quiet. The proactive plan answers `tool-ran` here and removes not one word.
    test("a silent follow-up that ran a tool still loses its token", async () => {
      const contactInboxId = 7261;
      await seedConv(9261, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9261`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        base: appDb,
        deps: {
          makeModel: () =>
            new LabelsThenSkipsModel() as unknown as BaseChatModel,
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });
      expect(outcome).toBe("silent");
      expect(s.messages).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      expect(
        after.filter((m) => textOf(m).includes(FOLLOWUP_SKIP_SENTINEL)),
      ).toEqual([]);
      // The ACT keeps its record: a label really was applied, and no removal here can undo it.
      expect(after.some((m) => m.getType() === "tool")).toBe(true);
      expect(
        after.some((m) => ((m as AIMessage).tool_calls?.length ?? 0) > 0),
      ).toBe(true);
    });

    // The scope, pinned. A turn that produced no text at all left nothing to be read as something
    // said, so it pays no checkpointer round trip — and the history keeps what it had.
    test("a follow-up that wrote nothing at all is not rolled back", async () => {
      const contactInboxId = 7260;
      await seedConv(9260, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9260`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        base: appDb,
        deps: {
          makeModel: () => new RetiringModel(() => {}, ""),
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });
      expect(outcome).toBe("silent");
      expect(s.messages).toEqual([]);
      const after = await channel(checkpointer, graphThreadId);
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
    });

    test("a turn that reached the customer stays in the history, where it belongs", async () => {
      const contactInboxId = 7253;
      await seedConv(9253, contactInboxId);
      const graphThreadId = contactInboxThreadId(
        tenantId,
        instanceId,
        contactInboxId,
      );
      const checkpointer = new MemorySaver();
      await seedHistory(checkpointer, graphThreadId);
      const s = stub();
      const outcome = await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:9253`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        stillWanted: async () => true,
        base: appDb,
        deps: {
          makeModel: () =>
            new RetiringModel(() => {}, "Oi, ainda precisa de ajuda?"),
          makeClient: s.makeClient,
          checkpointer,
          persistUsage: async () => {},
        },
      });

      expect(outcome).toBe("messaged");
      expect(s.messages).toEqual([[9253, "Oi, ainda precisa de ajuda?"]]);
      const after = await channel(checkpointer, graphThreadId);
      expect(after.some((m) => isNudgeTurn(m))).toBe(true);
      expect(after.map(textOf).join("\n")).toContain("ainda precisa de ajuda");
    });
  },
);
