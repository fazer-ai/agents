import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { MemorySaver } from "@langchain/langgraph";
import type {
  Prisma,
  PrismaClient,
  SchedulerJobKind,
} from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { chatwootThreadId, resolveGraphThreadId } from "@/graph/checkpointer";
import { buildThreadStateGraph, THREAD_STATE_NODE } from "@/graph/thread-state";
import { failsUntilAccountFixed } from "@/lib/provider-failure";
import type { TenantContext } from "@/lib/tenancy";
import {
  announceDeadResume,
  resumeAtOpeningHandler,
} from "@/modules/availability/resume-job";
import { mediaFallbackHandler } from "@/modules/chatwoot/channel-failure";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { reconcileFromChatwoot } from "@/modules/chatwoot/reconcile-sweep";
import {
  announceDeadRecovery,
  runRecoveryJob,
} from "@/modules/chatwoot/recover-delivery";
import {
  processChatwootDelivery,
  processRecordedChatwootDelivery,
} from "@/modules/chatwoot/webhook";
import {
  type AskedByPerson,
  handOverConversation,
} from "@/modules/conversations/handover";
import { handoverRequestHandler } from "@/modules/conversations/handover-request";
import { heldConversationsHandler } from "@/modules/conversations/held-job";
import {
  announceDeadDebounceFlush,
  flushDebounceJob,
} from "@/modules/debounce/handler";
import { followUpHandler } from "@/modules/followups/handlers";
import type { ClaimedJob } from "@/modules/scheduler/service";
import type { JobResult } from "@/modules/scheduler/worker";
import { seedChatwootInstance } from "./chatwoot";
import { heldChatwoot } from "./held-chatwoot";

// Two inboxes and three agents over a Chatwoot that keeps its conversations and their messages, driven by
// the webhook receiver and by the jobs it arms, so a test about who answers reads the messages the
// customer got and the bot that sent each.

export type Who = "A" | "B" | "C";
export const BOT: Record<Who, number> = { A: 4101, B: 4102, C: 4103 };
export const FOREIGN_BOT = 4199;
export const INBOX = { X: 410, Y: 411 } as const;
type InboxName = keyof typeof INBOX;

export interface Holder {
  type: "User" | "AgentBot" | null;
  id: number | null;
}
export const NOBODY: Holder = { type: null, id: null };
export const PERSON: Holder = { type: "User", id: 5 };
export const botOf = (who: Who): Holder => ({ type: "AgentBot", id: BOT[who] });

interface Message {
  attachments?: object[];
  id: number;
  content: string;
  message_type: number;
  private: boolean;
  created_at: number;
  sender?: { id: number; type: string };
  content_attributes?: Record<string, unknown>;
}

const JOBS: Record<
  string,
  (
    job: ClaimedJob,
    base: PrismaClient,
    deps: never,
    now: () => Date,
    signal?: AbortSignal,
  ) => Promise<JobResult | undefined>
> = {
  DEBOUNCE: (job, base, deps, _now, signal) =>
    flushDebounceJob({ job, base, deps, signal }),
  HELD_CONVERSATIONS: heldConversationsHandler,
  HANDOVER_REQUEST: handoverRequestHandler,
  FOLLOWUP: (job, base, deps) => followUpHandler(job, base, deps),
  RESUME_AT_OPENING: (job, base, deps, now) =>
    resumeAtOpeningHandler(job, base, { ...(deps as object), now }),
  MEDIA_TEXT_FALLBACK: (job, base, deps) =>
    mediaFallbackHandler(job, base, (deps as { makeClient: never }).makeClient),
  DELIVERY_RECOVERY: (job, base, deps) => runRecoveryJob(job, base, deps),
};

export async function handoverWorld(p: {
  su: PrismaClient;
  app: PrismaClient;
  slug: string;
}) {
  const { su, app } = p;
  const tenantId = (
    await su.tenant.create({ data: { name: p.slug, slug: p.slug } })
  ).id;
  const ctx: TenantContext = { tenantId, userId: null, role: "TENANT_ADMIN" };
  const instanceId = (
    await seedChatwootInstance(su, {
      tenantId,
      accountId: 4100,
      baseUrl: `https://chat.${p.slug}.example`,
      adminToken: encryptJson("ADMIN"),
    })
  ).id;
  const key = await su.vaultEntry.create({
    data: { tenantId, name: "k", secret: encryptJson("sk-test") },
    select: { id: true },
  });

  let cw = heldChatwoot();
  let memory = new MemorySaver();
  let clock = Date.now();
  let messageId = 100;
  let conv = 41_000;
  let deliveries = 0;
  // What each model call was given, and by whose prompt.
  let asked: Array<{ who: Who; text: string }> = [];
  let sent: Array<{ conv: number; id: number; who: Who; content: string }> = [];
  // Runs as the model is asked, inside the turn.
  let duringModel: ((who: Who, conv: number) => Promise<void>) | null = null;
  let says: ((who: Who) => AIMessage | null) | null = null;
  let onSend: ((who: Who, conv: number) => Promise<void>) | null = null;
  const agent = {} as Record<Who, bigint>;
  const inbox = {} as Record<InboxName, bigint>;

  class Voice extends BaseChatModel {
    constructor() {
      super({});
    }
    _llmType() {
      return "voice";
    }
    override bindTools(_tools: BindToolsInput[]) {
      return this;
    }
    async _generate(messages: BaseMessage[]): Promise<ChatResult> {
      const text = messages.map((m) => String(m.content)).join("\n");
      const who = (/SOU O AGENTE ([ABC])/.exec(text)?.[1] ?? "?") as Who;
      asked.push({ who, text });
      await duringModel?.(who, conv);
      const message = says?.(who) ?? new AIMessage(`resposta de ${who}`);
      return { generations: [{ text: String(message.content), message }] };
    }
  }

  // What a model that stays silent says: the tool, and then nothing. With no reason the tool knows, it is
  // refused, and the turn ends with nothing said and nothing chosen.
  const silence = (
    who: Who,
    args: Record<string, unknown> = { reason: "x" },
  ) => {
    let called = false;
    return (w: Who): AIMessage | null => {
      if (w !== who) return null;
      const message = called
        ? new AIMessage("")
        : new AIMessage({
            content: "",
            tool_calls: [{ name: "skip_reply", args, id: "skip" }],
          });
      called = true;
      return message;
    };
  };
  const page = (id: number) =>
    (cw.messages.get(id) ?? []) as unknown as Message[];
  const say = (
    id: number,
    m: Omit<Message, "id" | "created_at" | "private">,
  ) => {
    messageId += 1;
    cw.messages.set(id, [
      ...(cw.messages.get(id) ?? []),
      {
        id: messageId,
        private: false,
        created_at: Math.floor(Date.now() / 1000),
        ...m,
      },
    ]);
    return messageId;
  };
  const makeClient = async (cfg: {
    adminToken?: string;
    botToken?: string;
  }) => {
    const client = await cw.makeClient(cfg);
    const extra: Record<string, unknown> = {
      sendMessage: async (
        id: number,
        content: string,
        o: { sendId?: string } = {},
      ) => {
        const who = (Object.keys(BOT) as Who[]).find(
          (w) => cfg.botToken === `BOT-${BOT[w]}`,
        );
        if (!who) throw new Error("a message with no bot of these agents");
        await onSend?.(who, id);
        const m = say(id, {
          content,
          message_type: 1,
          sender: { id: BOT[who], type: "agent_bot" },
          content_attributes: { fazer_ai_send_id: o.sendId ?? "engine:x" },
        });
        sent.push({ conv: id, id: m, who, content });
        return { id: m };
      },
      getMessages: async (
        id: number,
        at: { before?: number; after?: number } = {},
      ) => {
        if (deaf.has(id)) throw new Error("Chatwoot does not answer");
        await duringReading?.();
        return {
          payload:
            at.after !== undefined
              ? page(id)
                  .filter((m) => m.id > (at.after as number))
                  .slice(0, 100)
              : page(id)
                  .filter((m) => at.before === undefined || m.id < at.before)
                  .slice(-20),
        };
      },
      getAccountLocale: async () => "pt_BR",
      listPinnedConversationIds: async () => new Set<number>(),
      listInboxConversations: async (
        inboxNumber: number,
        status: string,
        n: number,
      ) => {
        await duringListing?.();
        return n > 1
          ? []
          : ids
              .filter((id) => {
                const c = cw.at(id);
                return c.inboxId === inboxNumber && c.status === status;
              })
              .map((id) => ({
                id,
                status,
                assigneeType: cw.at(id).assigneeType,
                lastActivityAt: new Date(
                  (page(id).at(-1)?.created_at ?? 0) * 1000,
                ),
              }));
      },
    };
    return new Proxy(client as object, {
      get: (t, k) =>
        k === "then"
          ? undefined
          : (extra[k as string] ??
            (t as Record<string, unknown>)[k as string] ??
            (async () => (String(k).startsWith("list") ? [] : {}))),
    });
  };
  let duringListing: (() => Promise<void>) | null = null;
  // Runs as the messages of a conversation are read, before any turn starts.
  let duringReading: (() => Promise<void>) | null = null;
  let ids: number[] = [];
  // A delivery whose turn never started goes to its recovery, as the live route sends it.
  let handsToRecovery = false;
  // The conversations whose messages cannot be read.
  const deaf = new Set<number>();

  // The endpoint that says whether a contact is served.
  let authFetch: typeof fetch | null = null;

  const deps = () =>
    ({
      makeClient,
      ...(authFetch ? { contactAuthFetch: authFetch } : {}),
      makeModel: () => new Voice(),
      checkpointer: memory,
      sleep: async () => {},
    }) as never;

  const world = {
    tenantId,
    ctx,
    instanceId,
    agent,
    inbox,
    deps,
    makeClient,
    get cw() {
      return cw;
    },
    get asked() {
      return asked;
    },
    get sent() {
      return sent;
    },
    // Who sent each message the customer got in this conversation, in order.
    answers: (id: number) =>
      sent.filter((s) => s.conv === id).map((s) => s.who),
    duringModel: (fn: typeof duringModel) => {
      duringModel = fn;
    },
    duringListing: (fn: typeof duringListing) => {
      duringListing = fn;
    },
    duringReading: (fn: typeof duringReading) => {
      duringReading = fn;
    },
    onSend: (fn: typeof onSend) => {
      onSend = fn;
    },
    says: (fn: typeof says) => {
      says = fn;
    },
    authFetch: (fn: typeof authFetch) => {
      authFetch = fn;
    },
    handsToRecovery: () => {
      handsToRecovery = true;
    },
    say,
    page,
    silence,
    breakReads: (id: number, broken: boolean) => {
      if (broken) deaf.add(id);
      else deaf.delete(id);
    },

    // Puts messages in the conversation's memory, as an earlier turn left them.
    remember: async (c: { number: number }, messages: BaseMessage[]) => {
      await buildThreadStateGraph(memory).updateState(
        {
          configurable: {
            thread_id: resolveGraphThreadId(
              tenantId,
              instanceId,
              c.number,
              410_000 + c.number,
            ),
          },
        },
        { messages },
        THREAD_STATE_NODE,
      );
    },

    // Agents, inboxes and conversations from the start.
    async reset() {
      cw = heldChatwoot();
      memory = new MemorySaver();
      clock = Date.now();
      asked = [];
      sent = [];
      ids = [];
      deaf.clear();
      handsToRecovery = false;
      duringModel = duringListing = duringReading = onSend = says = null;
      authFetch = null;
      for (const table of [
        "scheduler_jobs",
        "conversations",
        "inboxes",
        "agents",
        "chatwoot_webhook_deliveries",
      ])
        await su.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      await su.chatwootInstance.update({
        where: { id: instanceId },
        data: { retiredBotIds: [], reconciledUntil: null },
      });
      for (const who of ["A", "B", "C"] as const) {
        agent[who] = (
          await su.agent.create({
            data: {
              tenantId,
              name: `Agente ${who}`,
              systemPrompt: `SOU O AGENTE ${who}`,
              mode: "production",
              enabled: true,
              modelConfig: {
                provider: "openai",
                model: "gpt-4o-mini",
                credentialRef: `vault:${key.id}`,
              },
              settings: { debounce: { enabled: true, windowSeconds: 5 } },
            },
          })
        ).id;
        await su.chatwootAgentBot.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            agentId: agent[who],
            chatwootAgentBotId: BOT[who],
            accessToken: encryptJson(`BOT-${BOT[who]}`),
            webhookSecret: encryptJson("S"),
            webhookRouteTokenHash: `${p.slug}-${who}`,
            name: `Agente ${who}`,
          },
        });
      }
      for (const [name, who] of [
        ["X", "A"],
        ["Y", "C"],
      ] as const) {
        inbox[name] = (
          await su.inbox.create({
            data: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootInboxId: INBOX[name],
              name: `Caixa ${name}`,
              agentId: agent[who],
            },
          })
        ).id;
        cw.attached.set(INBOX[name], BOT[who]);
      }
    },

    // One conversation, the same in Chatwoot and in the mirror.
    async conversation(
      holder: Holder = NOBODY,
      o: { status?: string; inbox?: InboxName } = {},
    ) {
      conv += 1;
      ids.push(conv);
      const status = o.status ?? "pending";
      const at = o.inbox ?? "X";
      cw.put(conv, {
        status,
        assigneeType: holder.type,
        assigneeId: holder.id,
        inboxId: INBOX[at],
      });
      const row = await su.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conv,
          contactInboxId: 410_000 + conv,
          threadId: chatwootThreadId(tenantId, instanceId, conv),
          inboxId: inbox[at],
          status,
          assigneeType: holder.type,
          assigneeId: holder.id,
        },
        select: { id: true },
      });
      return { number: conv, id: row.id };
    },
    row: (id: bigint) =>
      su.conversation.findUniqueOrThrow({
        where: { id },
        include: { handover: true, handoverMessages: true },
      }),

    handOver: (
      c: { id: bigint },
      from: Who,
      to: Who,
      messageIds: number[] = [],
      askedBy?: AskedByPerson,
    ) =>
      handOverConversation({
        tenantId,
        conversationDbId: c.id,
        fromAgentId: agent[from],
        toAgentId: agent[to],
        messageIds,
        ...(askedBy ? { askedBy } : {}),
        base: app,
      }),

    // An event of the conversation as Chatwoot has it now, on the routes named.
    async deliver(
      c: { number: number },
      event: { message: number } | "conversation_updated",
      routes: Who[],
      o: { deliveryId?: string } = {},
    ) {
      const at = cw.at(c.number);
      const outgoing = (x: Message) => x.message_type === 1;
      const conversation = {
        id: c.number,
        inbox_id: at.inboxId,
        status: at.status,
        contact_inbox: { id: 410_000 + c.number },
        meta: {
          assignee_type: at.assigneeType,
          assignee:
            at.assigneeId === null ? null : { id: at.assigneeId, name: "h" },
          sender: { id: 77, name: "Cliente", phone_number: "+5511999990000" },
        },
        channel: "Channel::Api",
        last_activity_at: Math.floor(at.updatedAt),
        updated_at: at.updatedAt,
      };
      const m =
        event === "conversation_updated"
          ? null
          : page(c.number).find((x) => x.id === event.message);
      const normalized = normalizeChatwootEvent(
        m
          ? {
              // One of ours is only heard of again when the channel says what became of it.
              event: outgoing(m) ? "message_updated" : "message_created",
              id: m.id,
              private: false,
              content: m.content,
              message_type: outgoing(m) ? "outgoing" : "incoming",
              content_attributes: m.content_attributes ?? {},
              attachments: m.attachments ?? [],
              created_at: m.created_at,
              sender: outgoing(m)
                ? { id: m.sender?.id, name: "Agente", type: "agent_bot" }
                : { id: 77, name: "Cliente", type: null },
              conversation,
            }
          : { event: "conversation_updated", ...conversation },
      );
      if (!normalized) throw new Error("payload did not normalize");
      for (const route of routes) {
        deliveries += 1;
        const at = await su.inbox.findFirst({
          where: {
            chatwootInstanceId: instanceId,
            chatwootInboxId: cw.at(c.number).inboxId,
          },
          select: { bindingGeneration: true },
        });
        const row = await su.chatwootWebhookDelivery.create({
          data: {
            tenantId,
            chatwootInstanceId: instanceId,
            routeAgentBotId: BOT[route],
            bindingGeneration: at?.bindingGeneration ?? null,
            deliveryId: o.deliveryId ?? `${p.slug}-${deliveries}`,
            event: normalized.event,
            status: "PENDING",
            conversationId: c.number,
            inboundMessageId: m && !outgoing(m) ? m.id : null,
          },
          select: { id: true },
        });
        const delivery = {
          tenantId,
          instanceId,
          deliveryRowId: row.id,
          agentBotId: BOT[route],
          normalized,
          base: app,
          deps: deps(),
        };
        if (handsToRecovery)
          await processRecordedChatwootDelivery({
            ...delivery,
            receiptBindingGeneration: at?.bindingGeneration ?? null,
          });
        else await processChatwootDelivery(delivery);
      }
    },
    // The customer writes: Chatwoot tells the inbox's bot, and the bot that holds the conversation.
    async write(
      c: { number: number },
      content: string,
      routes?: Who[],
      attachments?: object[],
    ) {
      const id = say(c.number, {
        content,
        ...(attachments ? { attachments } : {}),
        message_type: 0,
        sender: { id: 77, type: "contact" },
      });
      const at = cw.at(c.number);
      const inboxBot = cw.attached.get(at.inboxId);
      const to = (Object.keys(BOT) as Who[]).filter(
        (w) =>
          BOT[w] === inboxBot ||
          (at.assigneeType === "AgentBot" && at.assigneeId === BOT[w]),
      );
      await world.deliver(c, { message: id }, routes ?? to);
      return id;
    },
    // Moves the conversation in Chatwoot and tells us.
    async move(
      c: { number: number },
      next: { status?: string; holder?: Holder; inbox?: InboxName },
      routes: Who[] = ["A"],
    ) {
      cw.move(c.number, {
        ...(next.status ? { status: next.status } : {}),
        ...(next.holder
          ? { assigneeType: next.holder.type, assigneeId: next.holder.id }
          : {}),
        ...(next.inbox ? { inboxId: INBOX[next.inbox] } : {}),
      });
      await world.deliver(c, "conversation_updated", routes);
    },

    // Runs every job armed until none is left, in the order they are due, the clock of the pass over held
    // conversations moving with them.
    async settle(max = 200) {
      for (let i = 0; i < max; i++) if (!(await world.settle1())) return;
      throw new Error("the jobs did not end");
    },
    // The next of them alone, failed when its deadline (`signal`) ended it. False when there is none.
    async settle1(signal?: AbortSignal): Promise<boolean> {
      {
        const job = await su.schedulerJob.findFirst({
          where: {
            tenantId,
            status: "PENDING",
            kind: { in: Object.keys(JOBS) as SchedulerJobKind[] },
          },
          orderBy: [{ runAt: "asc" }, { id: "asc" }],
        });
        if (!job) return false;
        clock = Math.max(clock, job.runAt.getTime());
        const claimed = await su.schedulerJob.update({
          where: { id: job.id },
          data: {
            status: "CLAIMED",
            claimSeq: { increment: 1 },
            claimedAt: new Date(),
          },
        });
        const write = (data: Prisma.SchedulerJobUncheckedUpdateInput) =>
          su.schedulerJob.updateMany({
            where: {
              id: job.id,
              status: "CLAIMED",
              claimSeq: claimed.claimSeq,
            },
            data,
          });
        try {
          const res = await JOBS[job.kind]?.(
            claimed as unknown as ClaimedJob,
            app,
            deps(),
            () => new Date(clock),
            signal,
          );
          if (signal?.aborted) throw new Error("past its deadline");
          if (res?.outcome === "fail") throw new Error(res.error);
          await write(
            res?.outcome === "reschedule"
              ? {
                  status: "PENDING",
                  runAt: res.runAt,
                  attempts: 0,
                  ...(res.payload || res.payloadPatch
                    ? {
                        payload: {
                          ...((res.payload ?? claimed.payload) as object),
                          ...res.payloadPatch,
                        } as Prisma.InputJsonValue,
                      }
                    : {}),
                }
              : { status: "DONE" },
          );
        } catch (err) {
          const dies = job.attempts >= 4 || failsUntilAccountFixed(err);
          const why = err instanceof Error ? err.message : String(err);
          await write(
            dies
              ? { status: "DEAD", lastError: why }
              : { status: "PENDING", attempts: job.attempts + 1 },
          );
          if (dies && job.kind === "DEBOUNCE")
            await announceDeadDebounceFlush(
              claimed as unknown as ClaimedJob,
              why,
              app,
              { makeClient: makeClient as never },
            );
          if (dies && job.kind === "RESUME_AT_OPENING")
            await announceDeadResume(
              claimed as unknown as ClaimedJob,
              why,
              app,
              { makeClient: makeClient as never },
            );
          if (dies && job.kind === "DELIVERY_RECOVERY")
            await announceDeadRecovery(
              claimed as unknown as ClaimedJob,
              why,
              app,
            );
        }
        return true;
      }
    },
    reconcile: () =>
      reconcileFromChatwoot({
        tenantId,
        base: app,
        makeClient: makeClient as never,
      }),
    async end() {
      await su.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
    },
  };
  return world;
}
