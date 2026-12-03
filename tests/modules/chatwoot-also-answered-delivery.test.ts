// A DELIVERY THE DIRECT REPLY ALSO ANSWERED IS SETTLED WITH IT. A turn that folded its
// message into the thread and then failed leaves that delivery open for the recovery. The next
// message's reply reads the older one, and its claim covers it. The older delivery is settled when
// that turn is over, whatever it ended as, so the recovery does not replay a message already answered.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { contactInboxThreadId } from "@/graph/checkpointer";
import { conversationStamp, messageIdsStamp } from "@/graph/markers";
import * as threadClaimModule from "@/graph/thread-claim";
import { buildThreadStateGraph } from "@/graph/thread-state";
import * as speaksModule from "@/modules/agents/speaks";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import * as sweepModule from "@/modules/chatwoot/delivery-sweep";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import * as failureNoteModule from "@/modules/conversations/failure-note";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { outboundUrl } from "../utils/outbound";
import {
  HandoffThenReplyModel,
  HandoffThenThrowModel,
} from "../utils/scripted-models";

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

const INBOX = 96;
const OUR_BOT = 9;
const REPLY = "Claro, vamos agendar.";
const CLOSING = "Vou te encaminhar para o time.";

const ACK = "Só um momento!";

let tenantId = 0n;
let instanceId = 0n;
let agentId = 0n;
let deliverySeq = 0;
const realFetch = globalThis.fetch;

// A slow HTTP tool whose acknowledgement goes out before it runs, granted to the agent for one test.
async function grantSlowTool(): Promise<{ revoke: () => Promise<void> }> {
  const tool = await suDb.toolDefinition.create({
    data: {
      tenantId,
      name: "consulta_lenta",
      label: "Consulta lenta",
      method: "GET",
      urlTemplate: outboundUrl("/v1/slow"),
      allowedHosts: [new URL(outboundUrl()).hostname],
      ackEnabled: true,
      ackMessage: ACK,
    },
  });
  const selection = await suDb.agentToolSelection.create({
    data: {
      tenantId,
      agentId,
      source: "HTTP",
      toolDefinitionId: tool.id,
      enabledTools: [],
      knowledgeBaseIds: [],
    },
  });
  return {
    revoke: async () => {
      await suDb.agentToolSelection.delete({ where: { id: selection.id } });
      await suDb.toolDefinition.delete({ where: { id: tool.id } });
    },
  };
}

// Calls the slow tool, with its holding message, and then replies.
function ackThenReply() {
  let rounds = 0;
  return {
    invoke: async () => new AIMessage(REPLY),
    bindTools: () => ({
      invoke: async () => {
        rounds += 1;
        if (rounds === 1)
          return new AIMessage({
            content: "",
            tool_calls: [
              {
                name: "consulta_lenta",
                args: { __wait_message: ACK },
                id: "call_slow",
              },
            ],
          });
        return new AIMessage(REPLY);
      },
    }),
  };
}

describe.skipIf(!dbUp)(
  "a delivery the direct reply also answered (issue #1902)",
  () => {
    beforeAll(async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof globalThis.fetch;
      const t = await suDb.tenant.create({
        data: { name: "AA", slug: `aa-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 34,
        baseUrl: "https://chat.also-answered.example",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "Atendente",
          mode: "production",
          systemPrompt: "Você é prestativa.",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: { debounce: { enabled: false }, split: { enabled: false } },
        },
        select: { id: true },
      });
      agentId = agent.id;
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
          chatwootAgentBotId: OUR_BOT,
          accessToken: encryptJson("BOT"),
          webhookSecret: encryptJson("S"),
          webhookRouteTokenHash: `aa-${process.pid}`,
          name: "bot",
        },
      });
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX,
          name: "Suporte",
          agentId: agent.id,
        },
      });
    });

    afterAll(async () => {
      globalThis.fetch = realFetch;
      if (!dbUp) return;
      for (const table of [
        "execution_logs",
        "scheduler_jobs",
        "message_reply_claims",
        "chatwoot_webhook_deliveries",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
        "agents",
        "chatwoot_instances",
        "chatwoot_deployments",
      ]) {
        await suDb
          .$executeRawUnsafe(
            `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
          )
          .catch(() => {});
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    test.each([
      ["a reply", 9601, "reply", "PROCESSING", "posted"],
      // NOTE: The closing line went out, and the turn then read the conversation as the team's. The
      // row was already reported lost, so its correction says it was answered.
      [
        "a transfer the turn then reads as taken over",
        9602,
        "transfer",
        "DEAD",
        "taken-over",
      ],
      // NOTE: The closing line went out on the failure path, and the turn then threw.
      [
        "a transfer whose next model call throws",
        9603,
        "transfer-throws",
        "PROCESSING",
        "error",
      ],
      // NOTE: The claim was won and the send then failed: nothing reached the customer, so the
      // correction says the message was consumed, not answered.
      ["a reply whose send fails", 9604, "reply-unsent", "DEAD", "error"],
      // NOTE: A slow tool's acknowledgement went out and the reply then failed: the holding message is
      // not the answer, so the correction says consumed.
      [
        "an acknowledgement before a reply whose send fails",
        9605,
        "ack-unsent",
        "DEAD",
        "error",
      ],
      // NOTE: The send was refused and the reconciliation read failed, so the reply may or may not be
      // with the customer: the row stays where the loss list has it, with no correction either way.
      [
        "a reply whose send cannot be confirmed",
        9606,
        "reply-unconfirmed",
        "DEAD",
        "posted-partial",
      ],
      // NOTE: ...on a live row the sweep never reached, whose combined mark after the turn cannot be
      // stored: tx2 marks the row before it closes it, so it is not closed without the doubt.
      [
        "a reply whose send cannot be confirmed and whose first mark fails",
        9618,
        "reply-unconfirmed-hook-unstored",
        "DEAD",
        "posted-partial",
      ],
      // NOTE: A transfer whose closing line was refused, on a conversation the mirror still calls the
      // bot's: the turn ends as posted, and nothing it sent reached the customer.
      [
        "a transfer whose closing line was refused",
        9608,
        "transfer-line-unsent",
        "DEAD",
        "posted",
      ],
      // NOTE: The same doubt on a transfer's closing line sent on the failure path, before a throw.
      [
        "a transfer whose closing line cannot be confirmed before a throw",
        9609,
        "transfer-unconfirmed-throws",
        "DEAD",
        "error",
      ],
      // NOTE: The same throw on a live delivery whose observer read then fails: the handler throws to
      // leave the message for the sweep, so its own row has to still be open for the sweep to find.
      [
        "a transfer whose closing line cannot be confirmed before a throw and a failed observer read",
        9611,
        "transfer-unconfirmed-unread",
        "DEAD",
        "error",
      ],
      // NOTE: ...and the sweep reports that row lost between the settlement and the throw.
      [
        "a transfer whose closing line cannot be confirmed before a throw, a sweep and a failed observer read",
        9612,
        "transfer-unconfirmed-unread-swept",
        "DEAD",
        "error",
      ],
      // NOTE: ...or between the settlement and an observer read that answers, so the handler goes on to
      // tx2, which finds the row DEAD and decides it.
      [
        "a transfer whose closing line cannot be confirmed before a throw, then a sweep",
        9613,
        "transfer-unconfirmed-swept",
        "DEAD",
        "error",
      ],
      // NOTE: ...or a recovery claims the swept row before tx2: tx2 closes only its own claim, so the
      // recovery's stays open, and decides the row the recovery is about to replay.
      [
        "a transfer whose closing line cannot be confirmed before a throw, then a sweep and a recovery's claim",
        9614,
        "transfer-unconfirmed-reclaimed",
        "DEAD",
        "error",
      ],
      // NOTE: ...or the decision cannot be stored, neither right after the turn nor by tx2: the delivery
      // throws instead of reporting itself processed, and its failure path stores it.
      [
        "a transfer whose closing line cannot be confirmed before a throw, then a sweep and a decision that fails once",
        9615,
        "transfer-unconfirmed-swept-unstored",
        "DEAD",
        "error",
      ],
      // NOTE: ...or a turn that returns normally, decides its row and then sees a recovery claim it
      // (after the sweep) before the settlement: the decision is there before the claim, and neither the
      // settlement nor tx2 closes the recovery's claim.
      [
        "a transfer whose closing line cannot be confirmed, then a recovery's claim before the settlement",
        9616,
        "transfer-unconfirmed-reclaimed-early",
        "DEAD",
        "taken-over",
      ],
      // NOTE: The same doubt on a transfer's closing line.
      [
        "a transfer whose closing line cannot be confirmed",
        9607,
        "transfer-unconfirmed",
        "DEAD",
        "taken-over",
      ],
    ] as const)(
      "the older message's open delivery is settled once %s claimed it",
      async (_label, convId, model, strandedStatus, expected) => {
        const contactInboxId = 96_000 + convId;
        const checkpointer = new MemorySaver();
        // NOTE: Message 1's turn folded it in and then failed: its words are in the thread, its
        // delivery is still PROCESSING, and nothing claimed it.
        await buildThreadStateGraph(checkpointer).updateState(
          {
            configurable: {
              thread_id: contactInboxThreadId(
                tenantId,
                instanceId,
                contactInboxId,
              ),
            },
          },
          {
            messages: [
              new HumanMessage({
                id: "turn:1",
                content: "oi",
                additional_kwargs: {
                  ...conversationStamp(convId),
                  ...messageIdsStamp([1]),
                },
              }),
            ],
          },
        );
        const stranded = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `aa-${process.pid}-stranded-${convId}`,
            event: "message_created",
            status: strandedStatus,
            claimedAt: new Date(),
            conversationId: convId,
            inboundMessageId: 1,
            routeAgentBotId: OUR_BOT,
            routeObserved: false,
          },
          select: { id: true },
        });

        const sent: string[] = [];
        const reclaimed = model === "transfer-unconfirmed-reclaimed";
        const unstored = model === "transfer-unconfirmed-swept-unstored";
        const hookUnstored = model === "reply-unconfirmed-hook-unstored";
        const reclaimedEarly = model === "transfer-unconfirmed-reclaimed-early";
        const sweptAnswered =
          model === "transfer-unconfirmed-swept" || reclaimed || unstored;
        const swept =
          model === "transfer-unconfirmed-unread-swept" || sweptAnswered;
        const unread =
          model === "transfer-unconfirmed-unread" ||
          model === "transfer-unconfirmed-unread-swept";
        const unconfirmed =
          model === "reply-unconfirmed" ||
          hookUnstored ||
          model === "transfer-unconfirmed" ||
          model === "transfer-unconfirmed-throws" ||
          reclaimedEarly ||
          unread ||
          sweptAnswered;
        // An earlier delivery of the trigger message itself, already reported lost: the trigger's
        // own settlement reaches it too, and an unconfirmed send must not correct it either.
        const sibling = unconfirmed
          ? await suDb.chatwootWebhookDelivery.create({
              data: {
                tenantId,
                chatwootInstanceId: instanceId,
                deliveryId: `aa-${process.pid}-sibling-${convId}`,
                event: "message_created",
                status: "DEAD",
                claimedAt: new Date(),
                conversationId: convId,
                inboundMessageId: 2,
                routeAgentBotId: OUR_BOT,
                routeObserved: false,
              },
              select: { id: true },
            })
          : null;
        let sendRefused = false;
        // The trigger's own row, which the sweep reports lost while an unconfirmed send is refused.
        const own: { id: bigint | null } = { id: null };
        const client = {
          getMessages: async () => {
            if (sendRefused && unconfirmed)
              throw new Error("chatwoot unavailable");
            return {
              payload: [
                { id: 1, content: "oi", message_type: 0, private: false },
                {
                  id: 2,
                  content: "queria agendar",
                  message_type: 0,
                  private: false,
                },
              ],
            };
          },
          sendMessage: async (_c: number, content: string) => {
            if (
              model === "reply-unsent" ||
              model === "reply-unconfirmed" ||
              hookUnstored ||
              (model === "ack-unsent" && content === REPLY) ||
              ((model === "transfer-unconfirmed" ||
                model === "transfer-unconfirmed-throws" ||
                reclaimedEarly ||
                unread ||
                sweptAnswered ||
                model === "transfer-line-unsent") &&
                content === CLOSING)
            ) {
              sendRefused = true;
              if (
                unconfirmed &&
                !unread &&
                !sweptAnswered &&
                !hookUnstored &&
                own.id !== null
              )
                await suDb.chatwootWebhookDelivery.update({
                  where: { id: own.id },
                  // NOTE: the sweep reported the row lost and a recovery claimed it back, with a claim of
                  // its own, while the turn ran.
                  data: reclaimedEarly
                    ? {
                        status: "PROCESSING",
                        claimedAt: new Date(Date.now() + 1000),
                      }
                    : { status: "DEAD" },
                });
              throw new Error("send failed");
            }
            sent.push(content);
            return {};
          },
          toggleTyping: async () => ({}),
          markRead: async () => ({}),
          sendPrivateNote: async () => ({}),
          toggleStatus: async () => {
            if (model === "transfer-line-unsent") return {};
            await suDb.conversation.updateMany({
              where: { tenantId, chatwootConversationId: convId },
              data: { status: "open", assigneeType: "User", assigneeId: 41 },
            });
            return {};
          },
        } as unknown as ChatwootClient;

        const n = normalizeChatwootEvent({
          event: "message_created",
          id: 2,
          private: false,
          content: "queria agendar",
          message_type: "incoming",
          sender: { id: 77, name: "Cliente", type: null },
          conversation: {
            id: convId,
            inbox_id: INBOX,
            status: "pending",
            contact_inbox: { id: contactInboxId },
            meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
            channel: "Channel::Api",
            last_activity_at: Math.floor(Date.now() / 1000),
            updated_at: Math.floor(Date.now() / 1000),
          },
        });
        if (!n) throw new Error("payload did not normalize");
        deliverySeq += 1;
        const delivery = await suDb.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            deliveryId: `aa-${process.pid}-${deliverySeq}`,
            event: "message_created",
            status: "PENDING",
            // What the receiver records at insert, for the cases that read the trigger's own row.
            ...(unconfirmed
              ? {
                  conversationId: convId,
                  inboundMessageId: 2,
                  routeAgentBotId: OUR_BOT,
                  routeObserved: false,
                }
              : {}),
          },
          select: { id: true },
        });
        own.id = delivery.id;
        const seen: { outcome: string | null } = { outcome: null };
        const slowTool = model === "ack-unsent" ? await grantSlowTool() : null;
        const observes =
          unread || sweptAnswered
            ? spyOn(speaksModule, "agentObservesNow").mockImplementation(
                async () => {
                  if (swept)
                    await suDb.chatwootWebhookDelivery.update({
                      where: { id: delivery.id },
                      data: { status: "DEAD" },
                    });
                  // A recovery claims the row the sweep reported lost, with a claim of its own.
                  if (reclaimed)
                    await suDb.chatwootWebhookDelivery.update({
                      where: { id: delivery.id },
                      data: {
                        status: "PROCESSING",
                        claimedAt: new Date(Date.now() + 1000),
                      },
                    });
                  return sweptAnswered ? "no" : "unreadable";
                },
              )
            : null;
        // The turn's combined mark, then tx2's own, refused: the failure path is what marks the row.
        const realDecide = sweepModule.decideUnconfirmedRow;
        const realDoubtful = sweepModule.decideDoubtfulRows;
        let refusedOwn = 0;
        let refusedHook = 0;
        const atRetry: { marked: boolean | null } = { marked: null };
        const lossy = unstored
          ? spyOn(sweepModule, "decideUnconfirmedRow").mockImplementation(
              async (params, status) => {
                if (params.deliveryRowId === delivery.id) {
                  if (refusedOwn === 0) {
                    refusedOwn += 1;
                    throw new Error("mark not stored");
                  }
                  atRetry.marked ??= await markedRow(delivery.id);
                }
                return realDecide(params, status);
              },
            )
          : null;
        const lossyHook =
          unstored || hookUnstored
            ? spyOn(sweepModule, "decideDoubtfulRows").mockImplementation(
                async (params) => {
                  if (params.ownRowId === delivery.id) {
                    refusedHook += 1;
                    throw new Error("marks not stored");
                  }
                  return realDoubtful(params);
                },
              )
            : null;
        // Whether this row was decided when the turn's own settlement of the message ran: the tail
        // after the turn is where a recovery claim (after the sweep) can arrive.
        const realRetire = sweepModule.retireCoveredDeliveries;
        const atSettlement: { decided: boolean | null } = { decided: null };
        // ...and when the turn released its durable claim, after which another worker can take the
        // thread while this one is still finishing.
        const realRelease = threadClaimModule.clearTurnOwning;
        const atRelease: {
          decided: boolean | null;
          olderDecided: boolean | null;
        } = { decided: null, olderDecided: null };
        const releasing = reclaimedEarly
          ? spyOn(threadClaimModule, "clearTurnOwning").mockImplementation(
              async (...args) => {
                if (atRelease.decided === null) {
                  atRelease.decided = await markedRow(delivery.id);
                  atRelease.olderDecided = await markedRow(stranded.id);
                }
                return realRelease(...args);
              },
            )
          : null;
        const settling = reclaimedEarly
          ? spyOn(sweepModule, "retireCoveredDeliveries").mockImplementation(
              async (args) => {
                if (
                  atSettlement.decided === null &&
                  "messageIds" in args &&
                  args.messageIds?.includes(2)
                )
                  atSettlement.decided = await markedRow(delivery.id);
                return realRetire(args);
              },
            )
          : null;
        let handovers = 0;
        const announcing = spyOn(
          failureNoteModule,
          "announceFailedTurn",
        ).mockImplementation(async () => {
          handovers += 1;
          return "not-lost";
        });
        let threw = false;
        await processChatwootDelivery({
          tenantId,
          instanceId,
          deliveryRowId: delivery.id,
          agentBotId: OUR_BOT,
          normalized: n,
          base: appDb,
          onDirectTurn: (r) => {
            seen.outcome = r.kind === "outcome" ? r.outcome : "error";
          },
          deps: {
            makeModel: () =>
              model === "reply" ||
              model === "reply-unsent" ||
              model === "reply-unconfirmed" ||
              hookUnstored
                ? new FakeListChatModel({ responses: [REPLY] })
                : model === "ack-unsent"
                  ? (ackThenReply() as unknown as BaseChatModel)
                  : model === "transfer" ||
                      model === "transfer-unconfirmed" ||
                      reclaimedEarly ||
                      model === "transfer-line-unsent"
                    ? (new HandoffThenReplyModel(
                        "Vou te encaminhar!",
                        CLOSING,
                      ) as unknown as BaseChatModel)
                    : (new HandoffThenThrowModel(
                        CLOSING,
                      ) as unknown as BaseChatModel),
            makeClient: async () => client,
            checkpointer,
          },
        })
          .catch((e) => {
            if (!unread && !unstored) throw e;
            threw = true;
          })
          .finally(async () => {
            observes?.mockRestore();
            lossy?.mockRestore();
            lossyHook?.mockRestore();
            settling?.mockRestore();
            announcing.mockRestore();
            releasing?.mockRestore();
            if (slowTool) await slowTool.revoke();
          });

        expect(seen.outcome).toBe(expected);
        expect(threw).toBe(unread || unstored);
        // NOTE: a turn whose send may have landed hands nothing over when it throws: the team would be
        // asked for a second answer.
        if (unconfirmed) expect(handovers).toBe(0);
        // NOTE: refused right after the turn and again by tx2, then stored by the failure path.
        if (unstored) {
          expect({ refusedHook, refusedOwn }).toEqual({
            refusedHook: 1,
            refusedOwn: 1,
          });
          expect(atRetry.marked).toBe(false);
          expect(await markedRow(delivery.id)).toBe(true);
        }
        if (reclaimedEarly) {
          expect(atRelease.decided).toBe(true);
          // NOTE: and the older message the reply also claimed, already reported lost.
          expect(atRelease.olderDecided).toBe(true);
          expect(atSettlement.decided).toBe(true);
        }
        expect(sent).toEqual(
          model === "reply"
            ? [REPLY]
            : model === "reply-unsent" ||
                unconfirmed ||
                model === "transfer-line-unsent"
              ? []
              : model === "ack-unsent"
                ? [ACK]
                : [CLOSING],
        );
        const conv = await suDb.conversation.findFirstOrThrow({
          where: { tenantId, chatwootConversationId: convId },
          select: { id: true },
        });
        expect(
          (
            await suDb.messageReplyClaim.findMany({
              where: { conversationId: conv.id },
              select: { messageId: true },
              orderBy: { messageId: "asc" },
            })
          ).map((r) => r.messageId),
        ).toEqual([1, 2]);
        const row = await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
          where: { id: stranded.id },
          select: { status: true },
        });
        expect(row.status).toBe(unconfirmed ? "DEAD" : "PROCESSED");
        if (sibling) {
          expect(
            (
              await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
                where: { id: sibling.id },
                select: { status: true },
              })
            ).status,
          ).toBe("DEAD");
          // NOTE: the trigger's own row, reported lost while the turn ran, is not closed by the
          // delivery path's last write either. Not swept and left by a throw, it is still open, and
          // decided all the same, so the recovery the sweep arms for it does not answer again.
          expect(
            (
              await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
                where: { id: delivery.id },
                select: { status: true },
              })
            ).status,
          ).toBe(
            (unread && !swept) || reclaimed || reclaimedEarly
              ? "PROCESSING"
              : hookUnstored
                ? "PROCESSED"
                : "DEAD",
          );
          if (hookUnstored) {
            expect(refusedHook).toBe(1);
            expect(await markedRow(delivery.id)).toBe(true);
          }
        }
        const corrections = await flowLogRows(suDb, {
          where: { tenantId, conversationId: conv.id, stage: "delivery" },
          select: { detail: true },
          orderBy: { id: "asc" },
        });
        expect(
          corrections
            .map(
              (c) => c.detail as { outcome?: string; conversationId?: number },
            )
            .filter((d) => d.conversationId === convId)
            .map((d) => d.outcome),
        ).toEqual(
          // NOTE: each row left DEAD by a send that could not be confirmed gets the line that decides
          // it, so its queued recovery does not later say it went unanswered and hand it over: the
          // older message's, the earlier delivery of the trigger, and the trigger's own.
          unconfirmed
            ? ["unconfirmed", "unconfirmed", "unconfirmed"]
            : strandedStatus === "DEAD"
              ? [
                  model === "reply-unsent" ||
                  model === "ack-unsent" ||
                  model === "transfer-line-unsent"
                    ? "consumed_late"
                    : "answered_late",
                ]
              : [],
        );
      },
    );

    // A duplicate of a message another turn's reply already claimed stands down before its model, while
    // that turn may still be sending: it settles its own delivery and leaves the winner's to the winner.
    test("a duplicate that stands down before its model settles only its own delivery", async () => {
      const convId = 9610;
      const contactInboxId = 96_000 + convId;
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          contactInboxId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastEventAt: new Date(),
          replyClaimFloorMessageId: 0,
          lastRepliedMessageId: 2,
        },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 2,
          reason: "CLAIMED",
        },
      });
      const winner = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-winner-${convId}`,
          event: "message_created",
          status: "PROCESSING",
          claimedAt: new Date(),
          conversationId: convId,
          inboundMessageId: 2,
          routeAgentBotId: OUR_BOT,
          routeObserved: false,
        },
        select: { id: true },
      });
      const n = normalizeChatwootEvent({
        event: "message_created",
        id: 2,
        private: false,
        content: "queria agendar",
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        conversation: {
          id: convId,
          inbox_id: INBOX,
          status: "pending",
          contact_inbox: { id: contactInboxId },
          meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          channel: "Channel::Api",
          last_activity_at: Math.floor(Date.now() / 1000),
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      if (!n) throw new Error("payload did not normalize");
      deliverySeq += 1;
      const duplicate = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-${deliverySeq}`,
          event: "message_created",
          status: "PENDING",
        },
        select: { id: true },
      });
      let modelCalls = 0;
      const seen: { outcome: string | null } = { outcome: null };
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: duplicate.id,
        agentBotId: OUR_BOT,
        normalized: n,
        base: appDb,
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel: () => {
            const model = new FakeListChatModel({ responses: [REPLY] });
            const invoke = model.invoke.bind(model);
            model.invoke = ((...args: Parameters<typeof invoke>) => {
              modelCalls += 1;
              return invoke(...args);
            }) as typeof model.invoke;
            return model;
          },
          makeClient: async () =>
            ({
              getMessages: async () => ({
                payload: [
                  {
                    id: 2,
                    content: "queria agendar",
                    message_type: 0,
                    private: false,
                  },
                ],
              }),
              sendMessage: async () => ({}),
              toggleTyping: async () => ({}),
              markRead: async () => ({}),
            }) as unknown as ChatwootClient,
          checkpointer: new MemorySaver(),
        },
      });
      expect({ outcome: seen.outcome, modelCalls }).toEqual({
        outcome: "superseded",
        modelCalls: 0,
      });
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { id: { in: [winner.id, duplicate.id] } },
        select: { id: true, status: true },
      });
      const status = (id: bigint) => rows.find((r) => r.id === id)?.status;
      expect({
        winner: status(winner.id),
        duplicate: status(duplicate.id),
      }).toEqual({ winner: "PROCESSING", duplicate: "PROCESSED" });
    });

    // The same duplicate, stalled long enough for the sweep to report its row lost and for the winner's
    // send, which could not be confirmed, to decide it. Standing down sends nothing, so its last write
    // does not close a row that waits on that send.
    test("a duplicate that stands down after another turn's doubtful send decided its row leaves it for the operator", async () => {
      const convId = 9617;
      const contactInboxId = 96_000 + convId;
      const conv = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: convId,
          contactInboxId,
          status: "pending",
          threadId: `${tenantId}:${instanceId}:${convId}`,
          lastEventAt: new Date(),
          replyClaimFloorMessageId: 0,
          lastRepliedMessageId: 2,
        },
        select: { id: true },
      });
      await suDb.messageReplyClaim.create({
        data: {
          tenantId,
          conversationId: conv.id,
          messageId: 2,
          reason: "CLAIMED",
        },
      });
      const winner = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-winner-${convId}`,
          event: "message_created",
          status: "PROCESSING",
          claimedAt: new Date(),
          conversationId: convId,
          inboundMessageId: 2,
          routeAgentBotId: OUR_BOT,
          routeObserved: false,
        },
        select: { id: true },
      });
      const n = normalizeChatwootEvent({
        event: "message_created",
        id: 2,
        private: false,
        content: "queria agendar",
        message_type: "incoming",
        sender: { id: 77, name: "Cliente", type: null },
        conversation: {
          id: convId,
          inbox_id: INBOX,
          status: "pending",
          contact_inbox: { id: contactInboxId },
          meta: { assignee: null, sender: { id: 77, name: "Cliente" } },
          channel: "Channel::Api",
          last_activity_at: Math.floor(Date.now() / 1000),
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      if (!n) throw new Error("payload did not normalize");
      deliverySeq += 1;
      const duplicate = await suDb.chatwootWebhookDelivery.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          deliveryId: `aa-${process.pid}-${deliverySeq}`,
          event: "message_created",
          status: "PENDING",
        },
        select: { id: true },
      });
      let modelCalls = 0;
      let decidedMidTurn = 0;
      const seen: { outcome: string | null } = { outcome: null };
      await processChatwootDelivery({
        tenantId,
        instanceId,
        deliveryRowId: duplicate.id,
        agentBotId: OUR_BOT,
        normalized: n,
        base: appDb,
        onDirectTurn: (r) => {
          seen.outcome = r.kind === "outcome" ? r.outcome : "error";
        },
        deps: {
          makeModel: () => {
            const model = new FakeListChatModel({ responses: [REPLY] });
            const invoke = model.invoke.bind(model);
            model.invoke = ((...args: Parameters<typeof invoke>) => {
              modelCalls += 1;
              return invoke(...args);
            }) as typeof model.invoke;
            return model;
          },
          makeClient: async () =>
            ({
              getMessages: async () => {
                decidedMidTurn = (
                  await suDb.chatwootWebhookDelivery.updateMany({
                    where: { id: duplicate.id, status: "PROCESSING" },
                    data: { status: "DEAD", sendUnconfirmedAt: new Date() },
                  })
                ).count;
                return {
                  payload: [
                    {
                      id: 2,
                      content: "queria agendar",
                      message_type: 0,
                      private: false,
                    },
                  ],
                };
              },
              sendMessage: async () => ({}),
              toggleTyping: async () => ({}),
              markRead: async () => ({}),
            }) as unknown as ChatwootClient,
          checkpointer: new MemorySaver(),
        },
      });
      expect({ outcome: seen.outcome, modelCalls }).toEqual({
        outcome: "superseded",
        modelCalls: 0,
      });
      const rows = await suDb.chatwootWebhookDelivery.findMany({
        where: { id: { in: [winner.id, duplicate.id] } },
        select: { id: true, status: true },
      });
      const status = (id: bigint) => rows.find((r) => r.id === id)?.status;
      expect({
        winner: status(winner.id),
        duplicate: status(duplicate.id),
      }).toEqual({ winner: "PROCESSING", duplicate: "DEAD" });
      expect(decidedMidTurn).toBe(1);
    });
  },
);

// Whether the row carries the doubt of a send that could not be confirmed, which is what decides it.
async function markedRow(rowId: bigint): Promise<boolean> {
  return (
    (
      await suDb.chatwootWebhookDelivery.findUniqueOrThrow({
        where: { id: rowId },
        select: { sendUnconfirmedAt: true },
      })
    ).sendUnconfirmedAt !== null
  );
}
